import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { upsertExperimentSnapshot } from "@/lib/experiment-log";
import { transitionTopicStatus } from "@/lib/topic-state";
import { apiError, firstUnknownField, positiveInteger, readJsonObject } from "@/lib/api-validation";

// 티스토리에서 실제 예약글이 삭제됐음을 확인한 뒤 앱 상태를 ready로 되돌린다.
export async function POST(
  req: Request,
  { params }: { params: Promise<{ draftId: string }> }
) {
  const draftId = positiveInteger((await params).draftId);
  if (draftId === null) return apiError(400, "invalid_draft_id", "draftId must be a positive integer.", "draftId");
  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const unknown = firstUnknownField(body, ["remoteDeletionConfirmed", "note"]);
  if (unknown) return apiError(400, "unknown_field", `Unsupported field: ${unknown}.`, unknown);
  const note = typeof body.note === "string" ? body.note.trim() : "";
  if (body.remoteDeletionConfirmed !== true || !note) {
    return apiError(400, "deletion_confirmation_required", "티스토리 예약글 삭제 확인과 메모가 필요합니다.");
  }
  const conn = db();
  const draft = conn
    .prepare(
      `SELECT d.id, d.topic_id, t.status as topic_status
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE d.id = ?`
    )
    .get(draftId) as
    | { id: number; topic_id: number; topic_status: string }
    | undefined;

  if (!draft) return NextResponse.json({ error: "draft not found" }, { status: 404 });
  if (draft.topic_status !== "scheduled") {
    return NextResponse.json(
      { error: `예약 상태가 아닙니다 (현재: ${draft.topic_status}).` },
      { status: 409 }
    );
  }

  const tx = conn.transaction(() => {
    const unresolved = conn.prepare(
      `SELECT 1 FROM publish_job_items
       WHERE draft_id = ? AND status = 'uncertain' AND resolution_outcome IS NULL`
    ).get(draft.id);
    if (unresolved) return "uncertain" as const;
    const result = conn
      .prepare(
        `UPDATE posts SET cancelled_at = datetime('now'), schedule_verification_detail = ?
         WHERE draft_id = ? AND scheduled_at IS NOT NULL
            AND published_at IS NULL AND cancelled_at IS NULL`
      )
      .run(`manual unschedule after remote deletion: ${note}`, draft.id);
    if (result.changes !== 1) return "missing" as const;
    transitionTopicStatus(conn, draft.topic_id, "ready");
    upsertExperimentSnapshot(conn, draft.topic_id);
    return "ok" as const;
  });
  const result = tx.immediate();
  if (result === "uncertain") {
    return NextResponse.json(
      { error: "확인 필요 발행은 전용 예약됨/미등록 확인 절차로 처리해야 합니다." },
      { status: 409 }
    );
  }
  if (result === "missing") {
    return NextResponse.json(
      { error: "취소할 활성 예약 기록을 찾을 수 없습니다." },
      { status: 409 }
    );
  }

  return NextResponse.json({ ok: true, status: "ready", remoteDeletionConfirmed: true });
}
