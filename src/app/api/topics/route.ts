import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { CATEGORY_OPTIONS } from "@/lib/categories";
import {
  apiError,
  firstUnknownField,
  isIntegerInRange,
  isNullableString,
  readJsonObject,
} from "@/lib/api-validation";

const TOPIC_CREATE_FIELDS = ["title", "keyword", "category", "difficulty"] as const;
const DEFAULT_CATEGORY = CATEGORY_OPTIONS[0];

export async function GET() {
  const conn = db();

  const rows = conn
    .prepare(
       `SELECT t.*, d.id as draft_id,
               CASE WHEN t.status = 'queued' AND t.expires_at IS NOT NULL
                          AND datetime(t.expires_at) <= datetime('now')
                    THEN 1 ELSE 0 END as is_stale,
              (SELECT MAX(p.scheduled_at) FROM posts p
               WHERE p.draft_id = d.id AND p.cancelled_at IS NULL) as scheduled_at,
              -- 티스토리에 실제로 남아 있는 글(발행됨 또는 취소되지 않은 예약글).
              -- has_post_history는 발행 시도만으로 세워지므로 삭제 가능 판정에 쓰지 않는다.
              CASE WHEN d.tistory_draft_sequence IS NOT NULL OR EXISTS (
                     SELECT 1 FROM posts p
                      WHERE p.draft_id = d.id
                        AND (p.published_at IS NOT NULL OR p.cancelled_at IS NULL)
                   ) THEN 1 ELSE 0 END as has_live_post,
              CASE WHEN EXISTS (
                     SELECT 1 FROM publish_job_items pji
                      WHERE pji.topic_id = t.id
                        AND (pji.status IN ('pending', 'running', 'submitting', 'uncertain')
                          OR (pji.mode = 'draft' AND pji.status = 'scheduled' AND pji.handoff_at IS NULL))
                   ) OR EXISTS (
                     SELECT 1 FROM rewrite_apply_attempts ra JOIN posts p ON p.tistory_url = ra.page
                       WHERE p.draft_id = d.id AND ra.state IN ('prepared', 'submitting', 'uncertain')
                   ) THEN 1 ELSE 0 END as publish_in_flight,
              -- 자동 진행이 멈춘 이유: 마지막 초안 작업의 실패 사유 또는 발행대기 전환 차단 사유.
              CASE WHEN t.status IN ('queued', 'review') THEN (
                SELECT CASE WHEN j.status = 'succeeded' THEN json_extract(j.result, '$.readyBlocked')
                            ELSE COALESCE(j.error, '초안 생성이 취소되었습니다.') END
                  FROM jobs j
                 WHERE j.queue_version = 1 AND j.type = 'draft' AND j.idempotency_key = 'draft:' || t.id
                   AND j.status IN ('succeeded', 'failed', 'cancelled')
                 ORDER BY j.id DESC LIMIT 1
              ) END as pipeline_issue
       FROM topics t
       LEFT JOIN drafts d ON d.topic_id = t.id
       ORDER BY
         CASE t.status
           WHEN 'review' THEN 1
           WHEN 'ready' THEN 2
           WHEN 'thumbnailing' THEN 3
           WHEN 'drafting' THEN 4
           WHEN 'queued' THEN 5
           WHEN 'scheduled' THEN 6
           WHEN 'published' THEN 7
           WHEN 'archived' THEN 8
         END,
         t.sort_order, t.id`
    )
    .all() as ({ has_post_history: number } & Record<string, unknown>)[];
  return NextResponse.json(
    rows.map((row) => ({
      ...row,
      has_post_history: Boolean(row.has_post_history),
      has_live_post: Boolean(row.has_live_post),
      publish_in_flight: Boolean(row.publish_in_flight),
      is_stale: Boolean(row.is_stale),
    }))
  );
}

export async function POST(req: Request) {
  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const unknown = firstUnknownField(body, TOPIC_CREATE_FIELDS);
  if (unknown) return apiError(400, "unknown_field", `Unsupported field: ${unknown}.`, unknown);
  if (typeof body.title !== "string" || body.title.trim().length === 0) {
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
  const result = db()
    .prepare(
      "INSERT INTO topics (title, keyword, category, difficulty, status) VALUES (?, ?, ?, ?, 'queued')"
    )
    .run(body.title, body.keyword ?? null, body.category ?? DEFAULT_CATEGORY, body.difficulty ?? 1);
  return NextResponse.json({ id: Number(result.lastInsertRowid) });
}
