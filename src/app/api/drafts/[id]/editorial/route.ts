import { NextResponse } from "next/server";
import { apiError, positiveInteger } from "@/lib/api-validation";
import { CONTENT_POLICY_VERSION } from "@/lib/content-policy";
import { db } from "@/lib/db";
import { draftEditorialContextHash, editorialDetail, enqueueDraftEditorialReview } from "@/lib/draft-editorial";
import { projectDraftEditorialJob } from "@/lib/draft-editorial-jobs";
import { editorialContentHash } from "@/lib/editorial-policy";
import { getJob } from "@/lib/jobs";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const draftId = positiveInteger((await params).id);
  if (draftId === null) return apiError(400, "invalid_draft_id", "draft id must be positive", "id");
  const conn = db();
  const detail = conn.transaction(() => {
    const draft = conn.prepare("SELECT revision, title, meta_description, body_md FROM drafts WHERE id = ?").get(draftId) as {
      revision: number; title: string | null; meta_description: string | null; body_md: string | null;
    } | undefined;
    if (!draft) return null;
    const content = { title: draft.title ?? "", metaDescription: draft.meta_description ?? "", bodyMd: draft.body_md ?? "" };
    const active = conn.prepare(
      `SELECT id FROM jobs WHERE queue_version = 1 AND type = 'editorial.review'
         AND json_extract(payload, '$.draftId') = ? AND status IN ('pending','running')
       ORDER BY id DESC LIMIT 1`
    ).get(draftId) as { id: number } | undefined;
    const job = active ? getJob(active.id) : null;
    return {
      snapshot: {
        draftId, revision: draft.revision, contentHash: editorialContentHash(content),
        contextHash: draftEditorialContextHash(conn, draftId), ...content,
      },
      ...editorialDetail(conn, draftId, content),
      job: job ? projectDraftEditorialJob(job) : null,
    };
  })();
  if (!detail) return NextResponse.json({ error: "draft not found" }, { status: 404 });
  return NextResponse.json(detail, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const draftId = positiveInteger((await params).id);
  if (draftId === null) return apiError(400, "invalid_draft_id", "draft id must be positive", "id");
  const row = db().prepare(
    `SELECT d.revision, a.policy_version
     FROM drafts d LEFT JOIN draft_content_audits a
       ON a.draft_id = d.id AND a.draft_revision = d.revision
     WHERE d.id = ?`
  ).get(draftId) as { revision: number; policy_version: string | null } | undefined;
  if (!row) return NextResponse.json({ error: "draft not found" }, { status: 404 });
  if (row.policy_version !== CONTENT_POLICY_VERSION) return NextResponse.json({ error: "legacy draft has no current evidence audit" }, { status: 409 });
  const queued = enqueueDraftEditorialReview({ draftId, expectedRevision: row.revision });
  return NextResponse.json({ job: projectDraftEditorialJob(queued.job), inserted: queued.inserted }, { status: 202 });
}
