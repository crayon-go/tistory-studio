import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { deleteThumbnailDir } from "@/lib/thumbnail-storage";
import { CATEGORY_OPTIONS } from "@/lib/categories";
import {
  apiError,
  firstUnknownField,
  isIntegerInRange,
  isNullableString,
  positiveInteger,
  readJsonObject,
} from "@/lib/api-validation";

const TOPIC_PATCH_FIELDS = ["title", "keyword", "category", "difficulty", "sort_order"] as const;

// 로컬 상태만 남아 있는 단계 — 삭제해도 티스토리에 영향이 없다.
const DELETABLE_TOPIC_STATUSES: readonly string[] = ["queued", "review", "ready"];

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const topicId = positiveInteger(id);
  if (topicId === null) {
    return apiError(400, "invalid_topic_id", "Topic id must be a positive integer.", "id");
  }
  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  if ("status" in body) {
    return NextResponse.json(
      { error: "토픽 상태는 전용 워크플로에서만 변경할 수 있습니다." },
      { status: 400 }
    );
  }
  const unknown = firstUnknownField(body, TOPIC_PATCH_FIELDS);
  if (unknown) return apiError(400, "unknown_field", `Unsupported field: ${unknown}.`, unknown);
  if (Object.keys(body).length === 0) {
    return apiError(400, "empty_update", "At least one topic field is required.");
  }
  if (body.title !== undefined && (typeof body.title !== "string" || body.title.trim().length === 0)) {
    return apiError(400, "invalid_field", "title must be a non-empty string.", "title");
  }
  if (body.keyword !== undefined && !isNullableString(body.keyword)) {
    return apiError(400, "invalid_field", "keyword must be a string or null.", "keyword");
  }
  if (
    body.category !== undefined &&
    (typeof body.category !== "string" || !(CATEGORY_OPTIONS as readonly string[]).includes(body.category))
  ) {
    return apiError(400, "invalid_field", "category must be a supported category.", "category");
  }
  if (body.difficulty !== undefined && !isIntegerInRange(body.difficulty, 1, 3)) {
    return apiError(400, "invalid_field", "difficulty must be an integer between 1 and 3.", "difficulty");
  }
  if (body.sort_order !== undefined && !isIntegerInRange(body.sort_order, 0, Number.MAX_SAFE_INTEGER)) {
    return apiError(400, "invalid_field", "sort_order must be a non-negative integer.", "sort_order");
  }
  const fields: string[] = [];
  const values: (string | number | null)[] = [];
  for (const k of ["title", "keyword", "category", "difficulty", "sort_order"]) {
    if (k in body) {
      fields.push(`${k} = ?`);
      values.push(body[k] as string | number | null);
    }
  }
  values.push(topicId);
  const updated = db().prepare(`UPDATE topics SET ${fields.join(", ")} WHERE id = ?`).run(...values);
  if (updated.changes === 0) {
    return NextResponse.json(
      { error: "topic_not_found", message: "주제를 찾을 수 없습니다." },
      { status: 404 }
    );
  }
  return NextResponse.json({ ok: true });
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const topicId = positiveInteger(id);
  if (topicId === null) {
    return apiError(400, "invalid_topic_id", "Topic id must be a positive integer.", "id");
  }
  const conn = db();
  const topic = conn
    .prepare("SELECT status FROM topics WHERE id = ?")
    .get(topicId) as { status: string } | undefined;
  if (!topic) {
    return NextResponse.json(
      { error: "topic_not_found", message: "주제를 찾을 수 없습니다." },
      { status: 404 }
    );
  }
  if (!DELETABLE_TOPIC_STATUSES.includes(topic.status)) {
    return NextResponse.json(
      {
        error: "topic_not_deletable",
        message: "대기·검수·발행대기 상태의 주제만 삭제할 수 있습니다.",
        status: topic.status,
      },
      { status: 409 }
    );
  }
  // Preserve remote drafts and unresolved effects even when local posts were cancelled.
  const remote = conn
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM posts p JOIN drafts d ON d.id = p.draft_id
           WHERE d.topic_id = ?
             AND (p.published_at IS NOT NULL OR p.cancelled_at IS NULL)) AS live_posts,
         (SELECT COUNT(*) FROM drafts d WHERE d.topic_id = ? AND d.tistory_draft_sequence IS NOT NULL) AS remote_drafts,
         (SELECT COUNT(*) FROM rewrite_apply_attempts ra JOIN posts p ON p.tistory_url = ra.page
            JOIN drafts d ON d.id = p.draft_id WHERE d.topic_id = ?
              AND ra.state IN ('prepared', 'submitting', 'uncertain')) AS rewrites,
         (SELECT COUNT(*) FROM publish_job_items pji
           WHERE pji.topic_id = ?
             AND (pji.status IN ('pending', 'running', 'submitting', 'uncertain')
               OR (pji.mode = 'draft' AND pji.status = 'scheduled' AND pji.handoff_at IS NULL))) AS in_flight`
    )
    .get(topicId, topicId, topicId, topicId) as { live_posts: number; remote_drafts: number; rewrites: number; in_flight: number };
  if (remote.in_flight > 0 || remote.rewrites > 0 || remote.remote_drafts > 0) {
    return NextResponse.json(
      {
        error: "topic_publish_in_flight",
        message: "발행 작업이 진행 중이거나 확인 대기 중인 주제는 삭제할 수 없습니다.",
      },
      { status: 409 }
    );
  }
  if (remote.live_posts > 0) {
    return NextResponse.json(
      {
        error: "topic_has_live_post",
        message:
          "티스토리에 남아 있는 글(발행 또는 예약)이 있습니다. 예약 취소 또는 원격 삭제를 먼저 처리하세요.",
      },
      { status: 409 }
    );
  }

  const draftIds = conn
    .prepare("SELECT id FROM drafts WHERE topic_id = ?")
    .all(topicId) as { id: number }[];
  const deleted = conn
    .prepare(
      `DELETE FROM topics
       WHERE id = ?
         AND status IN (${DELETABLE_TOPIC_STATUSES.map(() => "?").join(", ")})
         AND NOT EXISTS (
           SELECT 1 FROM posts p JOIN drafts d ON d.id = p.draft_id
            WHERE d.topic_id = topics.id
              AND (p.published_at IS NOT NULL OR p.cancelled_at IS NULL)
         )
         AND NOT EXISTS (
           SELECT 1 FROM drafts d WHERE d.topic_id = topics.id AND d.tistory_draft_sequence IS NOT NULL
         )
         AND NOT EXISTS (
           SELECT 1 FROM rewrite_apply_attempts ra JOIN posts p ON p.tistory_url = ra.page
             JOIN drafts d ON d.id = p.draft_id WHERE d.topic_id = topics.id
               AND ra.state IN ('prepared', 'submitting', 'uncertain')
         )
         AND NOT EXISTS (
           SELECT 1 FROM publish_job_items pji
            WHERE pji.topic_id = topics.id
              AND (pji.status IN ('pending', 'running', 'submitting', 'uncertain')
                OR (pji.mode = 'draft' AND pji.status = 'scheduled' AND pji.handoff_at IS NULL))
         )`
    )
    .run(topicId, ...DELETABLE_TOPIC_STATUSES);
  if (deleted.changes !== 1) {
    return NextResponse.json(
      { error: "topic_delete_conflict", message: "주제 상태가 변경되어 삭제하지 못했습니다." },
      { status: 409 }
    );
  }
  await Promise.all(
    draftIds.map(({ id: draftId }) =>
      deleteThumbnailDir(draftId).catch((err) => {
        console.warn(`[topic-delete] thumbnail cleanup failed for draft ${draftId}:`, err);
      })
    )
  );
  return NextResponse.json({ ok: true, deleted: { id: topicId } });
}
