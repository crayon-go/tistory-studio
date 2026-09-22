import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { currentDraftAudit, insertDraftContentAudit } from "@/lib/content-audit-store";
import { draftEditorialContextHash } from "@/lib/draft-editorial";
import {
  apiError,
  firstUnknownField,
  isNullableString,
  positiveInteger,
  readJsonObject,
} from "@/lib/api-validation";

const DRAFT_PATCH_FIELDS = [
  "expectedRevision",
  "title",
  "body_md",
  "tags",
  "meta_description",
  "tistory_category",
  "selected_thumbnail_key",
  "autoSave",
  "snapshot",
] as const;
const DRAFT_TEXT_FIELDS = [
  "title",
  "body_md",
  "tags",
  "meta_description",
  "tistory_category",
  "selected_thumbnail_key",
] as const;

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const draftId = positiveInteger(id);
  if (draftId === null) {
    return apiError(400, "invalid_draft_id", "Draft id must be a positive integer.", "id");
  }
  const conn = db();
  const draft = conn.transaction(() => {
    const row = conn
    .prepare(
      `SELECT d.*, t.title as topic_title, t.keyword, t.category as topic_category, t.status as topic_status,
              a.policy_version as content_policy_version, a.model_id as generation_model_id,
              a.evidence_bundle, a.collection_errors, a.claim_audit,
              COALESCE(d.quality_state, a.quality_state) as quality_state, d.quality_reasons
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       LEFT JOIN draft_content_audits a
         ON a.draft_id = d.id AND a.draft_revision = d.revision
       WHERE d.id = ?`
    )
    .get(draftId) as Record<string, unknown> | undefined;
    return row ? { ...row, editorial_context_hash: draftEditorialContextHash(conn, draftId) } : null;
  })();
  if (!draft) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(draft, { headers: { "Cache-Control": "no-store" } });
}

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const draftId = positiveInteger(id);
  if (draftId === null) {
    return apiError(400, "invalid_draft_id", "Draft id must be a positive integer.", "id");
  }
  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const unknown = firstUnknownField(body, DRAFT_PATCH_FIELDS);
  if (unknown) return apiError(400, "unknown_field", `Unsupported field: ${unknown}.`, unknown);
  const expectedRevision = body.expectedRevision;
  if (typeof expectedRevision !== "number" || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    return NextResponse.json(
      { error: "invalid_revision", message: "expectedRevision이 필요합니다." },
      { status: 400 }
    );
  }
  for (const field of DRAFT_TEXT_FIELDS) {
    if (body[field] !== undefined && !isNullableString(body[field])) {
      return apiError(400, "invalid_field", `${field} must be a string or null.`, field);
    }
  }
  for (const field of ["autoSave", "snapshot"] as const) {
    if (body[field] !== undefined && typeof body[field] !== "boolean") {
      return apiError(400, "invalid_field", `${field} must be a boolean.`, field);
    }
  }
  const fields: string[] = [];
  const values: (string | number | null)[] = [];
  for (const k of [
    "title",
    "body_md",
    "tags",
    "meta_description",
    "tistory_category",
    "selected_thumbnail_key",
  ]) {
    if (k in body) {
      fields.push(`${k} = ?`);
      values.push((body[k] as string | null | undefined) ?? null);
    }
  }
  const conn = db();
  if (fields.length === 0) {
    const current = conn
      .prepare("SELECT revision, updated_at, auto_saved_at FROM drafts WHERE id = ?")
      .get(draftId) as
      | { revision: number; updated_at: string | null; auto_saved_at: string | null }
      | undefined;
    if (!current) {
      return NextResponse.json(
        { error: "draft_not_found", message: "초안을 찾을 수 없습니다." },
        { status: 404 }
      );
    }
    if (current.revision !== expectedRevision) return revisionConflict(conn, draftId);
    return NextResponse.json({ ok: true, ...current, snapshot: null });
  }
  if (body.autoSave) fields.push("auto_saved_at = datetime('now')");
  fields.push("updated_at = datetime('now')");
  fields.push("revision = revision + 1");
  values.push(draftId, expectedRevision as number);
  const tx = conn.transaction(() => {
    const inheritedAudit = currentDraftAudit(conn, draftId, expectedRevision);
    const updated = conn
      .prepare(
        `UPDATE drafts SET ${fields.join(", ")}
         WHERE id = ? AND revision = ?
         RETURNING revision, updated_at, auto_saved_at`
      )
      .get(...values) as
      | { revision: number; updated_at: string | null; auto_saved_at: string | null }
      | undefined;
    if (!updated) return null;

    if (inheritedAudit) {
      const current = conn.prepare(
        `SELECT d.title, d.body_md, d.meta_description
         FROM drafts d WHERE d.id = ?`
      ).get(draftId) as {
        title: string;
        body_md: string | null;
        meta_description: string | null;
      };
      insertDraftContentAudit(conn, {
        draftId,
        draftRevision: updated.revision,
        title: current.title,
        metaDescription: current.meta_description,
        bodyMd: current.body_md,
        modelId: inheritedAudit.model_id,
        generatedAt: inheritedAudit.generated_at,
        evidenceBundle: inheritedAudit.evidence_bundle,
        collectionErrors: inheritedAudit.collection_errors,
      });
    }

    const shouldSnapshot = body.snapshot === true || shouldCreateAutoSnapshot(conn, draftId, body.autoSave === true);
    let snapshot: { id: number; saved_at: string; source: string; draft_revision: number } | null = null;
    if (shouldSnapshot) {
      const source = body.autoSave ? "auto" : "manual";
      const result = conn
        .prepare(
          `INSERT INTO draft_versions
             (draft_id, title, body_md, tags, meta_description, tistory_category, source, draft_revision)
           SELECT id, title, body_md, tags, meta_description, tistory_category, ?, revision
           FROM drafts WHERE id = ?`
        )
        .run(source, draftId);
      snapshot = conn
        .prepare(
          `SELECT id, saved_at, source, draft_revision
           FROM draft_versions WHERE id = ?`
        )
        .get(Number(result.lastInsertRowid)) as typeof snapshot;
    }
    return { ...updated, snapshot };
  });
  const result = tx();
  if (!result) {
    const exists = conn.prepare("SELECT 1 FROM drafts WHERE id = ?").get(draftId);
    if (!exists) {
      return NextResponse.json(
        { error: "draft_not_found", message: "초안을 찾을 수 없습니다." },
        { status: 404 }
      );
    }
    return revisionConflict(conn, draftId);
  }
  return NextResponse.json({ ok: true, ...result });
}

function revisionConflict(conn: ReturnType<typeof db>, draftId: number) {
  const current = conn
    .prepare(
      `SELECT revision, title, body_md, tags, meta_description, tistory_category,
              selected_thumbnail_key, updated_at, auto_saved_at
       FROM drafts WHERE id = ?`
    )
    .get(draftId);
  return NextResponse.json(
    { error: "revision_conflict", message: "다른 저장이 먼저 반영되었습니다.", current },
    { status: 409 }
  );
}

function shouldCreateAutoSnapshot(
  conn: ReturnType<typeof db>,
  draftId: number,
  autoSave: boolean
): boolean {
  if (!autoSave) return false;
  const row = conn
    .prepare(
      `SELECT id FROM draft_versions
       WHERE draft_id = ? AND source = 'auto' AND saved_at > datetime('now', '-10 minutes')
       LIMIT 1`
    )
    .get(draftId) as { id: number } | undefined;
  return !row;
}
