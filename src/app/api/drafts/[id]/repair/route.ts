import { NextResponse } from "next/server";
import { apiError, positiveInteger } from "@/lib/api-validation";
import { CONTENT_POLICY_VERSION } from "@/lib/content-policy";
import { db } from "@/lib/db";
import { enqueueDraftRepair } from "@/lib/draft-repair";
import { projectDraftRepairJob } from "@/lib/draft-repair-jobs";
import { getJob } from "@/lib/jobs";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const draftId = positiveInteger((await params).id);
  if (draftId === null) return apiError(400, "invalid_draft_id", "draft id must be positive", "id");
  const row = db().prepare(
    `SELECT id FROM jobs
     WHERE queue_version = 1 AND type = 'draft.repair'
       AND json_extract(payload, '$.draftId') = ?
     ORDER BY id DESC LIMIT 1`
  ).get(draftId) as { id: number } | undefined;
  const job = row ? getJob(row.id) : null;
  return NextResponse.json({ job: job ? projectDraftRepairJob(job) : null });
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
  if (row.policy_version !== CONTENT_POLICY_VERSION) {
    return NextResponse.json({ error: "legacy drafts are not auto-repaired" }, { status: 409 });
  }
  const queued = enqueueDraftRepair({ draftId, expectedRevision: row.revision, regenerateImage: true });
  return NextResponse.json({ job: projectDraftRepairJob(queued.job), inserted: queued.inserted }, { status: 202 });
}
