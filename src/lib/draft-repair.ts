import type Database from "better-sqlite3";
import { insertDraftContentAudit } from "./content-audit-store";
import {
  defaultContentRepairDependencies,
  runContentRepair,
  type ContentRepairDependencies,
  type ContentRepairResult,
} from "./content-repair";
import { CONTENT_POLICY_VERSION, parseEvidenceBundle } from "./content-policy";
import { db } from "./db";
import { enqueueJob, type JobRecord } from "./jobs";
import { type JobHandler, type JobHandlerContext, NonRetryableJobError } from "./job-worker";
import { commitThumbnailResult, readThumbnailGenerationSnapshot, ThumbnailConflictError } from "./thumbnail-cache";
import { generateAllThumbnailsStreaming } from "./thumbnails";
import { buildFactSheet, factSheetEvidenceBundle } from "./fact-sheet";

export const DRAFT_REPAIR_JOB_TYPE = "draft.repair";

export interface DraftRepairPayload {
  draftId: number;
  expectedRevision: number;
  regenerateImage: boolean;
}

export interface DraftRepairDependencies {
  engine: ContentRepairDependencies;
  generateThumbnails?: typeof generateAllThumbnailsStreaming;
}

export interface DraftRepairOutcome {
  draftId: number;
  sourceRevision: number;
  resultRevision: number;
  qualityState: ContentRepairResult["qualityState"];
  changed: boolean;
  attempts: number;
  remainingBlocks: string[];
  imageRegenerated: boolean;
}

export class DraftRepairConflictError extends Error {}

const defaultDependencies: DraftRepairDependencies = {
  engine: {
    ...defaultContentRepairDependencies,
    fetchEvidence: async ({ content }) => {
      const sheet = await buildFactSheet({ title: content.title, keyword: null });
      return { entries: factSheetEvidenceBundle(sheet).entries, errors: sheet.errors, coverage: sheet.coverage };
    },
  },
  generateThumbnails: generateAllThumbnailsStreaming,
};

export async function repairDraft(
  payload: DraftRepairPayload,
  dependencies: DraftRepairDependencies = defaultDependencies,
  options: { signal?: AbortSignal; jobId?: number; progress?: JobHandlerContext["progress"]; assertActive?: () => void } = {}
): Promise<DraftRepairOutcome> {
  const conn = db();
  options.assertActive?.();
  options.signal?.throwIfAborted();
  const source = loadRepairSource(conn, payload.draftId, payload.expectedRevision);
  if (!source) throw new DraftRepairConflictError("draft revision changed or current-policy audit missing");
  options.progress?.({ percent: 10, message: "품질 finding 분석", detail: { draftId: payload.draftId } });
  const result = await runContentRepair(
    {
      content: {
        title: source.title,
        metaDescription: source.meta_description ?? "",
        bodyMd: source.body_md ?? "",
      },
      evidenceBundle: source.evidence,
      collectionErrors: source.collectionErrors,
      signal: options.signal,
    },
    dependencies.engine
  );
  options.signal?.throwIfAborted();
  options.progress?.({ percent: 70, message: "수리 결과 재감사", detail: { state: result.qualityState } });

  let resultRevision = payload.expectedRevision;
  conn.transaction(() => {
    options.assertActive?.();
    options.signal?.throwIfAborted();
    const current = conn.prepare("SELECT revision FROM drafts WHERE id = ?").get(payload.draftId) as { revision: number } | undefined;
    if (current?.revision !== payload.expectedRevision) throw new DraftRepairConflictError("draft revision changed during repair");
    if (result.changed) {
      conn.prepare(
        `INSERT INTO draft_versions
           (draft_id, title, body_md, tags, meta_description, tistory_category, source, draft_revision)
         SELECT id, title, body_md, tags, meta_description, tistory_category, 'auto', revision
         FROM drafts WHERE id = ?`
      ).run(payload.draftId);
      const updated = conn.prepare(
        `UPDATE drafts SET title = ?, meta_description = ?, body_md = ?,
             selected_thumbnail_key = NULL, quality_state = ?, quality_reasons = ?,
             revision = revision + 1, updated_at = datetime('now')
         WHERE id = ? AND revision = ? RETURNING revision`
      ).get(
        result.content.title,
        result.content.metaDescription,
        result.content.bodyMd,
        result.qualityState,
        JSON.stringify(result.audit.findings.filter((finding) => finding.level === "block").map((finding) => finding.detail)),
        payload.draftId,
        payload.expectedRevision
      ) as { revision: number } | undefined;
      if (!updated) throw new DraftRepairConflictError("draft CAS failed");
      resultRevision = updated.revision;
      conn.prepare("DELETE FROM draft_thumbnails WHERE draft_id = ?").run(payload.draftId);
    }
    insertDraftContentAudit(conn, {
      draftId: payload.draftId,
      draftRevision: resultRevision,
      title: result.content.title,
      metaDescription: result.content.metaDescription,
      bodyMd: result.content.bodyMd,
      modelId: source.model_id,
      generatedAt: source.generated_at,
      evidenceBundle: result.evidenceBundle,
      collectionErrors: result.collectionErrors,
      qualityState: result.qualityState,
    });
    persistAttempts(conn, payload.draftId, payload.expectedRevision, resultRevision, options.jobId ?? null, result);
  })();

  let imageRegenerated = false;
  if (result.changed && payload.regenerateImage) {
    const imageRevision = await regenerateDraftImage(
      payload.draftId, resultRevision, options.signal ?? new AbortController().signal,
      dependencies.generateThumbnails ?? generateAllThumbnailsStreaming, options.assertActive
    );
    if (imageRevision !== null) {
      resultRevision = imageRevision;
      imageRegenerated = true;
    }
  }
  options.progress?.({ percent: 100, message: "자동 수리 완료", detail: { state: result.qualityState, resultRevision } });
  return {
    draftId: payload.draftId,
    sourceRevision: payload.expectedRevision,
    resultRevision,
    qualityState: result.qualityState,
    changed: result.changed,
    attempts: result.attempts.length,
    remainingBlocks: result.audit.findings.filter((finding) => finding.level === "block").map((finding) => finding.detail),
    imageRegenerated,
  };
}

export function enqueueDraftRepair(payload: DraftRepairPayload): { job: JobRecord; inserted: boolean } {
  if (!Number.isInteger(payload.draftId) || payload.draftId <= 0 || !Number.isInteger(payload.expectedRevision) || payload.expectedRevision < 0) {
    throw new Error("invalid draft repair payload");
  }
  return enqueueJob(DRAFT_REPAIR_JOB_TYPE, payload, {
    idempotencyKey: `draft-repair:${payload.draftId}:${payload.expectedRevision}`,
    maxAttempts: 1,
  });
}

export function createDraftRepairJobHandler(dependencies: DraftRepairDependencies = defaultDependencies): JobHandler {
  return async (context) => {
    const payload = parsePayload(context.payload);
    try {
      return await repairDraft(payload, dependencies, {
        signal: context.signal,
        jobId: context.job.id,
        progress: context.progress,
        assertActive: () => {
          if (!context.heartbeat()) throw new NonRetryableJobError("image job cancelled or lease lost");
          context.signal.throwIfAborted();
        },
      });
    } catch (error) {
      if (error instanceof DraftRepairConflictError || error instanceof ThumbnailConflictError) throw new NonRetryableJobError(error.message);
      throw error;
    }
  };
}

export const draftRepairJobHandler = createDraftRepairJobHandler();

function loadRepairSource(conn: Database.Database, draftId: number, revision: number) {
  const row = conn.prepare(
    `SELECT d.title, d.meta_description, d.body_md, a.policy_version, a.model_id,
            a.generated_at, a.evidence_bundle, a.collection_errors
     FROM drafts d JOIN draft_content_audits a
       ON a.draft_id = d.id AND a.draft_revision = d.revision
     WHERE d.id = ? AND d.revision = ? AND a.policy_version = ?`
  ).get(draftId, revision, CONTENT_POLICY_VERSION) as {
    title: string; meta_description: string | null; body_md: string | null;
    policy_version: string; model_id: string; generated_at: string;
    evidence_bundle: string; collection_errors: string;
  } | undefined;
  if (!row) return null;
  const evidence = parseEvidenceBundle(row.evidence_bundle);
  let collectionErrors: string[];
  try {
    const parsed: unknown = JSON.parse(row.collection_errors);
    if (!Array.isArray(parsed) || parsed.some((error) => typeof error !== "string")) throw new Error("invalid collection errors");
    collectionErrors = parsed;
  } catch {
    // Historical malformed audit data must not silently become a clean collection.
    collectionErrors = [`invalid persisted collection_errors: ${row.collection_errors}`];
  }
  return evidence ? { ...row, evidence, collectionErrors } : null;
}

function persistAttempts(
  conn: Database.Database,
  draftId: number,
  sourceRevision: number,
  resultRevision: number,
  jobId: number | null,
  result: ContentRepairResult
) {
  const insert = conn.prepare(
    `INSERT INTO draft_repair_attempts
       (job_id, draft_id, source_revision, result_revision, attempt, findings, strategies,
        evidence_additions, before_excerpt, after_excerpt, compact_diff, result,
        remaining_blocks, started_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const attempt of result.attempts) {
    insert.run(
      jobId, draftId, sourceRevision,
      (["applied", "deterministic_applied", "patch_applied", "evidence_fetched"].includes(attempt.result) || attempt.evidenceAdditions.length > 0)
        ? resultRevision
        : null,
      attempt.attempt, JSON.stringify(attempt.findings), JSON.stringify(attempt.strategies),
      JSON.stringify(attempt.evidenceAdditions), attempt.beforeExcerpt, attempt.afterExcerpt,
      [
        attempt.compactDiff,
        attempt.collectionErrors.length ? `collectionErrors: ${JSON.stringify(attempt.collectionErrors)}` : null,
        attempt.resolvedCollectionErrors?.length ? `resolvedCollectionErrors: ${JSON.stringify(attempt.resolvedCollectionErrors)}` : null,
        attempt.coverage?.length ? `coverage: ${JSON.stringify(attempt.coverage)}` : null,
      ].filter(Boolean).join(" | ") || null,
      attempt.result, JSON.stringify(attempt.remainingBlocks),
      attempt.startedAt, attempt.finishedAt
    );
    bumpStat(conn, `result:${attempt.result}`);
    for (const finding of attempt.findings) bumpStat(conn, `finding:${finding.code}`);
    for (const strategy of attempt.strategies) bumpStat(conn, `strategy:${strategy}`);
  }
  bumpStat(conn, `quality:${result.qualityState}`);
}

function bumpStat(conn: Database.Database, metric: string) {
  conn.prepare(
    `INSERT INTO content_repair_stats (metric, count, updated_at) VALUES (?, 1, datetime('now'))
     ON CONFLICT(metric) DO UPDATE SET count = count + 1, updated_at = datetime('now')`
  ).run(metric);
}

async function regenerateDraftImage(
  draftId: number,
  expectedRevision: number,
  signal: AbortSignal,
  generateThumbnails: typeof generateAllThumbnailsStreaming,
  assertActive?: () => void
): Promise<number | null> {
  const conn = db();
  assertActive?.();
  signal.throwIfAborted();
  const snapshot = readThumbnailGenerationSnapshot(conn, draftId);
  if (!snapshot || snapshot.revision !== expectedRevision) {
    throw new DraftRepairConflictError("draft changed before image generation");
  }
  let revision: number | null = null;
  for await (const generated of generateThumbnails(snapshot.context, signal)) {
    const committed = await commitThumbnailResult(conn, draftId, snapshot, generated, signal, assertActive);
    if (committed.revision !== null) revision = committed.revision;
  }
  assertActive?.();
  signal.throwIfAborted();
  return revision;
}

function parsePayload(value: unknown): DraftRepairPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new NonRetryableJobError("invalid repair payload");
  const payload = value as Partial<DraftRepairPayload>;
  if (!Number.isInteger(payload.draftId) || Number(payload.draftId) <= 0 || !Number.isInteger(payload.expectedRevision) || Number(payload.expectedRevision) < 0) {
    throw new NonRetryableJobError("invalid repair payload");
  }
  return { draftId: Number(payload.draftId), expectedRevision: Number(payload.expectedRevision), regenerateImage: payload.regenerateImage !== false };
}
