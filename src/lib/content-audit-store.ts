import type Database from "better-sqlite3";
import { auditContentSafety, type ContentSafetyAudit } from "./content-safety";
import type { ContentQualityState } from "./content-safety";
import {
  CONTENT_POLICY_VERSION,
  composePublishMarkdown,
  type ContentEvidenceBundle,
} from "./content-policy";

export interface DraftContentAuditRow {
  policy_version: string;
  model_id: string;
  generated_at: string;
  evidence_bundle: string;
  collection_errors: string;
  claim_audit: string;
  quality_state: string | null;
}

export function insertDraftContentAudit(
  conn: Database.Database,
  input: {
    draftId: number;
    draftRevision: number;
    title: string;
    metaDescription: string | null;
    bodyMd: string | null;
    modelId: string;
    generatedAt: string;
    evidenceBundle: ContentEvidenceBundle | string;
    collectionErrors: string[] | string;
    qualityState?: ContentQualityState;
  }
): ContentSafetyAudit {
  const evidenceBundle = typeof input.evidenceBundle === "string"
    ? input.evidenceBundle
    : JSON.stringify(input.evidenceBundle);
  const collectionErrors = typeof input.collectionErrors === "string"
    ? input.collectionErrors
    : JSON.stringify(input.collectionErrors);
  const finalLead = firstParagraph(composePublishMarkdown(input.bodyMd, input.metaDescription).markdown);
  const computedAudit = auditContentSafety({
    title: input.title,
    metaDescription: input.metaDescription,
    bodyMd: input.bodyMd,
    finalLead,
    evidenceBundle,
    collectionErrors,
    strict: true,
  });
  const passedOverride = input.qualityState === "PASSED" || input.qualityState === "PASSED_WITH_WARNINGS";
  const audit = input.qualityState && !(passedOverride && computedAudit.findings.some((finding) => finding.level === "block"))
    ? { ...computedAudit, qualityState: input.qualityState }
    : computedAudit;
  conn.prepare(
    `INSERT INTO draft_content_audits
       (draft_id, draft_revision, policy_version, model_id, generated_at,
        evidence_bundle, collection_errors, claim_audit, quality_state, audited_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(draft_id, draft_revision) DO UPDATE SET
       policy_version = excluded.policy_version,
       model_id = excluded.model_id,
       generated_at = excluded.generated_at,
       evidence_bundle = excluded.evidence_bundle,
       collection_errors = excluded.collection_errors,
       claim_audit = excluded.claim_audit,
       quality_state = excluded.quality_state,
       audited_at = datetime('now')`
  ).run(
    input.draftId,
    input.draftRevision,
    CONTENT_POLICY_VERSION,
    input.modelId,
    input.generatedAt,
    evidenceBundle,
    collectionErrors,
    JSON.stringify(audit),
    audit.qualityState
  );
  conn.prepare(
    `UPDATE drafts SET quality_state = ?, quality_reasons = ?
     WHERE id = ? AND revision = ?`
  ).run(
    audit.qualityState,
    JSON.stringify(audit.findings.filter((finding) => finding.level === "block").map((finding) => finding.detail)),
    input.draftId,
    input.draftRevision
  );
  return audit;
}

export function currentDraftAudit(
  conn: Database.Database,
  draftId: number,
  revision: number
): DraftContentAuditRow | null {
  return (conn.prepare(
    `SELECT policy_version, model_id, generated_at, evidence_bundle, collection_errors, claim_audit, quality_state
     FROM draft_content_audits WHERE draft_id = ? AND draft_revision = ?`
  ).get(draftId, revision) as DraftContentAuditRow | undefined) ?? null;
}

export function inheritDraftContentAudit(
  conn: Database.Database,
  draftId: number,
  fromRevision: number,
  toRevision: number
): ContentSafetyAudit | null {
  const inherited = currentDraftAudit(conn, draftId, fromRevision);
  if (!inherited) return null;
  const draft = conn.prepare(
    "SELECT title, body_md, meta_description FROM drafts WHERE id = ?"
  ).get(draftId) as {
    title: string;
    body_md: string | null;
    meta_description: string | null;
  } | undefined;
  if (!draft) return null;
  return insertDraftContentAudit(conn, {
    draftId,
    draftRevision: toRevision,
    title: draft.title,
    metaDescription: draft.meta_description,
    bodyMd: draft.body_md,
    modelId: inherited.model_id,
    generatedAt: inherited.generated_at,
    evidenceBundle: inherited.evidence_bundle,
    collectionErrors: inherited.collection_errors,
    qualityState: isContentQualityState(inherited.quality_state)
      ? inherited.quality_state
      : undefined,
  });
}

function isContentQualityState(value: string | null): value is ContentQualityState {
  return value === "BLOCK" ||
    value === "PASSED" ||
    value === "PASSED_WITH_WARNINGS" ||
    value === "RESEARCH_REQUIRED" ||
    value === "REJECTED";
}

function firstParagraph(markdown: string): string {
  return markdown.split(/\n{2,}/).map((part) => part.trim()).find(Boolean) ?? "";
}
