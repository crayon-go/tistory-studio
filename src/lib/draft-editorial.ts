import type Database from "better-sqlite3";
import { insertDraftContentAudit } from "./content-audit-store";
import { CONTENT_POLICY_VERSION, parseEvidenceBundle } from "./content-policy";
import { db } from "./db";
import {
  defaultEditorialReviewDependencies,
  runEditorialReview,
  type EditorialReviewDependencies,
  type EditorialReviewResult,
} from "./editorial-review";
import {
  EDITORIAL_RUBRIC_VERSION,
  editorialContentHash,
  type EditorialEvaluation,
  type EditorialIndependenceMode,
  type EditorialVerdict,
} from "./editorial-policy";
import { enqueueJob, type JobRecord } from "./jobs";
import { NonRetryableJobError, type JobHandler, type JobHandlerContext } from "./job-worker";

export const EDITORIAL_REVIEW_JOB_TYPE = "editorial.review";

export interface DraftEditorialPayload {
  draftId: number;
  expectedRevision: number;
}

export interface DraftEditorialOutcome {
  draftId: number;
  sourceRevision: number;
  resultRevision: number;
  verdict: EditorialVerdict;
  confidence: number;
  changed: boolean;
  repairOutcome: string | null;
  reviewIds: number[];
}

export interface EditorialReviewView {
  id: number;
  draftRevision: number;
  reviewSequence: number;
  rubricVersion: string;
  modelId: string;
  independenceMode: EditorialIndependenceMode;
  scores: EditorialEvaluation["scores"];
  findings: EditorialEvaluation["findings"];
  verdict: EditorialVerdict;
  confidence: number;
  validationError: string | null;
  reviewedAt: string;
}

export class DraftEditorialConflictError extends Error {}

export async function reviewDraft(
  payload: DraftEditorialPayload,
  dependencies: EditorialReviewDependencies = defaultEditorialReviewDependencies,
  options: { signal?: AbortSignal; jobId?: number; progress?: JobHandlerContext["progress"] } = {}
): Promise<DraftEditorialOutcome> {
  const conn = db();
  const source = loadSource(conn, payload.draftId, payload.expectedRevision);
  if (!source) throw new DraftEditorialConflictError("draft revision changed or current-policy audit missing");
  options.progress?.({ percent: 10, message: "독립 편집 평가", detail: { phase: "reviewing", draftId: payload.draftId } });
  const result = await runEditorialReview({
    content: { title: source.title, metaDescription: source.meta_description ?? "", bodyMd: source.body_md ?? "" },
    context: {
      intendedReader: source.reader_problem || "개발 경험이 없는 IT/AI 관심 독자",
      searchIntent: source.search_intent || source.keyword || source.topic_title,
      evidenceBundle: source.evidence,
      deterministicAudit: source.deterministicAudit,
    },
    signal: options.signal,
  }, dependencies);
  options.signal?.throwIfAborted();
  options.progress?.({ percent: result.repair ? 75 : 90, message: result.repair ? "편집 수리 재검토" : "편집 평가 저장", detail: { phase: "reviewing", verdict: result.final.verdict } });

  let resultRevision = payload.expectedRevision;
  const reviewIds: number[] = [];
  conn.transaction(() => {
    const current = conn.prepare("SELECT revision FROM drafts WHERE id = ?").get(payload.draftId) as { revision: number } | undefined;
    if (current?.revision !== payload.expectedRevision) throw new DraftEditorialConflictError("draft revision changed during editorial review");
    const sequenceBase = nextReviewSequence(conn, payload.draftId, payload.expectedRevision);
    const firstId = insertReview(conn, {
      jobId: options.jobId ?? null,
      draftId: payload.draftId,
      draftRevision: payload.expectedRevision,
      sequence: sequenceBase,
      result,
      evaluation: result.initial,
      contentHash: editorialContentHash(result.initialContent),
    });
    reviewIds.push(firstId);

    if (result.changed) {
      conn.prepare(
        `INSERT INTO draft_versions
           (draft_id, title, body_md, tags, meta_description, tistory_category, source, draft_revision)
         SELECT id, title, body_md, tags, meta_description, tistory_category, 'auto', revision
         FROM drafts WHERE id = ?`
      ).run(payload.draftId);
      const updated = conn.prepare(
        `UPDATE drafts SET title = ?, meta_description = ?, body_md = ?,
             revision = revision + 1, updated_at = datetime('now')
         WHERE id = ? AND revision = ? RETURNING revision`
      ).get(result.content.title, result.content.metaDescription, result.content.bodyMd, payload.draftId, payload.expectedRevision) as { revision: number } | undefined;
      if (!updated) throw new DraftEditorialConflictError("draft editorial CAS failed");
      resultRevision = updated.revision;
    }
    insertDraftContentAudit(conn, {
      draftId: payload.draftId,
      draftRevision: resultRevision,
      title: result.content.title,
      metaDescription: result.content.metaDescription,
      bodyMd: result.content.bodyMd,
      modelId: source.model_id,
      generatedAt: source.generated_at,
      evidenceBundle: source.evidence,
      collectionErrors: source.collection_errors,
    });
    if (result.repair) {
      const secondId = insertReview(conn, {
        jobId: options.jobId ?? null,
        draftId: payload.draftId,
        draftRevision: resultRevision,
        sequence: nextReviewSequence(conn, payload.draftId, resultRevision),
        result,
        evaluation: result.final,
        contentHash: editorialContentHash(result.content),
      });
      reviewIds.push(secondId);
      conn.prepare(
        `INSERT INTO editorial_repair_receipts
           (job_id, draft_id, source_revision, result_revision, source_review_id, patches,
            outcome, reasons, deterministic_audit, before_hash, after_hash, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        options.jobId ?? null, payload.draftId, payload.expectedRevision,
        result.changed ? resultRevision : null, firstId, JSON.stringify(result.repair.patches),
        result.repair.outcome, JSON.stringify(result.repair.reasons),
        JSON.stringify(result.repair.deterministicAudit), result.repair.beforeHash,
        result.repair.afterHash, result.repair.startedAt, result.repair.finishedAt
      );
      bumpStat(conn, `repair:${result.repair.outcome}`);
    }
    conn.prepare(
      `UPDATE drafts SET editorial_policy_version = ?
       WHERE id = ? AND revision = ?`
    ).run(EDITORIAL_RUBRIC_VERSION, payload.draftId, resultRevision);
    bumpStat(conn, `verdict:${result.final.verdict}`);
    for (const finding of result.final.findings) bumpStat(conn, `finding:${finding.code}`);
  })();
  options.progress?.({ percent: 100, message: "독립 편집 평가 완료", detail: { phase: "complete", verdict: result.final.verdict, resultRevision } });
  return {
    draftId: payload.draftId,
    sourceRevision: payload.expectedRevision,
    resultRevision,
    verdict: result.final.verdict,
    confidence: result.final.confidence,
    changed: result.changed,
    repairOutcome: result.repair?.outcome ?? null,
    reviewIds,
  };
}

export function enqueueDraftEditorialReview(payload: DraftEditorialPayload): { job: JobRecord; inserted: boolean } {
  if (!Number.isInteger(payload.draftId) || payload.draftId <= 0 || !Number.isInteger(payload.expectedRevision) || payload.expectedRevision < 0) {
    throw new Error("invalid editorial review payload");
  }
  return enqueueJob(EDITORIAL_REVIEW_JOB_TYPE, payload, {
    idempotencyKey: `editorial-review:${payload.draftId}:${payload.expectedRevision}`,
    maxAttempts: 1,
  });
}

export function createDraftEditorialJobHandler(dependencies: EditorialReviewDependencies = defaultEditorialReviewDependencies): JobHandler {
  return async (context) => {
    const payload = parsePayload(context.payload);
    try {
      return await reviewDraft(payload, dependencies, { signal: context.signal, jobId: context.job.id, progress: context.progress });
    } catch (error) {
      if (error instanceof DraftEditorialConflictError) throw new NonRetryableJobError(error.message);
      throw error;
    }
  };
}

export const draftEditorialJobHandler = createDraftEditorialJobHandler();

export function currentEditorialReview(conn: Database.Database, input: {
  draftId: number;
  title: string;
  metaDescription: string | null;
  bodyMd: string | null;
}): EditorialReviewView | null {
  const hash = editorialContentHash(input);
  const row = conn.prepare(
    `SELECT id, draft_revision, review_sequence, rubric_version, model_id, independence_mode,
            scores, findings, verdict, confidence, validation_error, reviewed_at
     FROM draft_editorial_reviews
     WHERE draft_id = ? AND content_hash = ?
     ORDER BY id DESC LIMIT 1`
  ).get(input.draftId, hash) as ReviewRow | undefined;
  return row ? projectReview(row) : null;
}

export function editorialDetail(conn: Database.Database, draftId: number, content?: {
  title: string; metaDescription: string | null; bodyMd: string | null;
}) {
  const reviews = conn.prepare(
    `SELECT id, draft_revision, review_sequence, rubric_version, model_id, independence_mode,
            scores, findings, verdict, confidence, validation_error, reviewed_at
     FROM draft_editorial_reviews WHERE draft_id = ? ORDER BY id DESC LIMIT 10`
  ).all(draftId) as ReviewRow[];
  const receipt = conn.prepare(
    `SELECT outcome, reasons, patches, source_revision, result_revision, started_at, finished_at
     FROM editorial_repair_receipts WHERE draft_id = ? ORDER BY id DESC LIMIT 1`
  ).get(draftId) as Record<string, unknown> | undefined;
  return {
    current: content ? currentEditorialReview(conn, { draftId, ...content }) : null,
    reviews: reviews.map(projectReview),
    repair: receipt ? {
      ...receipt,
      reasons: parseJson(String(receipt.reasons)),
      patches: parseJson(String(receipt.patches)),
    } : null,
  };
}

interface ReviewRow {
  id: number; draft_revision: number; review_sequence: number; rubric_version: string;
  model_id: string; independence_mode: EditorialIndependenceMode; scores: string; findings: string;
  verdict: EditorialVerdict; confidence: number; validation_error: string | null; reviewed_at: string;
}

function projectReview(row: ReviewRow): EditorialReviewView {
  return {
    id: row.id,
    draftRevision: row.draft_revision,
    reviewSequence: row.review_sequence,
    rubricVersion: row.rubric_version,
    modelId: row.model_id,
    independenceMode: row.independence_mode,
    scores: parseJson(row.scores) as EditorialEvaluation["scores"],
    findings: parseJson(row.findings) as EditorialEvaluation["findings"],
    verdict: row.verdict,
    confidence: row.confidence,
    validationError: row.validation_error,
    reviewedAt: row.reviewed_at,
  };
}

function insertReview(conn: Database.Database, input: {
  jobId: number | null; draftId: number; draftRevision: number; sequence: number;
  result: EditorialReviewResult; evaluation: EditorialEvaluation; contentHash: string;
}): number {
  const inserted = conn.prepare(
    `INSERT INTO draft_editorial_reviews
       (job_id, draft_id, draft_revision, review_sequence, rubric_version, model_id,
        independence_mode, content_hash, scores, findings, verdict, confidence, validation_error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    input.jobId, input.draftId, input.draftRevision, input.sequence, EDITORIAL_RUBRIC_VERSION,
    input.result.modelId, input.result.independenceMode, input.contentHash,
    JSON.stringify(input.evaluation.scores), JSON.stringify(input.evaluation.findings),
    input.evaluation.verdict, input.evaluation.confidence, input.evaluation.validationError ?? null
  );
  return Number(inserted.lastInsertRowid);
}

function nextReviewSequence(conn: Database.Database, draftId: number, revision: number): number {
  const row = conn.prepare(
    "SELECT COALESCE(MAX(review_sequence), 0) + 1 next FROM draft_editorial_reviews WHERE draft_id = ? AND draft_revision = ?"
  ).get(draftId, revision) as { next: number };
  return row.next;
}

function loadSource(conn: Database.Database, draftId: number, revision: number) {
  const row = conn.prepare(
    `SELECT d.title, d.meta_description, d.body_md, t.title topic_title, t.keyword,
            t.reader_problem, t.search_intent, a.model_id, a.generated_at,
            a.evidence_bundle, a.collection_errors, a.claim_audit, a.policy_version
     FROM drafts d JOIN topics t ON t.id = d.topic_id
     JOIN draft_content_audits a ON a.draft_id = d.id AND a.draft_revision = d.revision
     WHERE d.id = ? AND d.revision = ? AND a.policy_version = ?`
  ).get(draftId, revision, CONTENT_POLICY_VERSION) as {
    title: string; meta_description: string | null; body_md: string | null; topic_title: string;
    keyword: string | null; reader_problem: string | null; search_intent: string | null;
    model_id: string; generated_at: string; evidence_bundle: string; collection_errors: string;
    claim_audit: string; policy_version: string;
  } | undefined;
  if (!row) return null;
  const evidence = parseEvidenceBundle(row.evidence_bundle);
  try {
    const deterministicAudit = JSON.parse(row.claim_audit);
    return evidence ? { ...row, evidence, deterministicAudit } : null;
  } catch {
    return null;
  }
}

function bumpStat(conn: Database.Database, metric: string) {
  conn.prepare(
    `INSERT INTO editorial_feedback_stats (metric, count, updated_at) VALUES (?, 1, datetime('now'))
     ON CONFLICT(metric) DO UPDATE SET count = count + 1, updated_at = datetime('now')`
  ).run(metric);
}

function parsePayload(value: unknown): DraftEditorialPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new NonRetryableJobError("invalid editorial review payload");
  const payload = value as Partial<DraftEditorialPayload>;
  if (!Number.isInteger(payload.draftId) || Number(payload.draftId) <= 0 || !Number.isInteger(payload.expectedRevision) || Number(payload.expectedRevision) < 0) {
    throw new NonRetryableJobError("invalid editorial review payload");
  }
  return { draftId: Number(payload.draftId), expectedRevision: Number(payload.expectedRevision) };
}

function parseJson(value: string): unknown {
  return JSON.parse(value);
}
