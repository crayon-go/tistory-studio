import type Database from "better-sqlite3";
import { db } from "./db";
import { upsertExperimentSnapshot } from "./experiment-log";
import { transitionTopicStatus } from "./topic-state";

export type PublishResolutionOutcome = "confirmed_scheduled" | "confirmed_absent";

export interface ResolvePublishItemInput {
  outcome: PublishResolutionOutcome;
  note: string;
  url?: string | null;
}

export interface PublishResolutionResult {
  itemId: number;
  outcome: PublishResolutionOutcome;
  alreadyResolved: boolean;
}

export class PublishResolutionError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409
  ) {
    super(message);
  }
}

interface ResolutionRow {
  id: number;
  job_id: number;
  draft_id: number;
  topic_id: number;
  scheduled_at: string;
  status: string;
  post_id: number | null;
  resolution_outcome: PublishResolutionOutcome | null;
  job_type: string;
  queue_version: number;
  job_status: string;
  draft_topic_id: number;
  topic_status: string;
  post_draft_id: number | null;
  post_scheduled_at: string | null;
  post_cancelled_at: string | null;
  post_published_at: string | null;
}

export function resolvePublishItem(
  itemId: number,
  input: ResolvePublishItemInput,
  conn: Database.Database = db()
): PublishResolutionResult {
  if (!Number.isInteger(itemId) || itemId <= 0) {
    throw new PublishResolutionError("유효한 발행 항목 ID가 필요합니다.", 400);
  }
  if (input.outcome !== "confirmed_scheduled" && input.outcome !== "confirmed_absent") {
    throw new PublishResolutionError("유효한 확인 결과가 필요합니다.", 400);
  }
  const note = input.note.trim();
  if (!note) throw new PublishResolutionError("확인 메모가 필요합니다.", 400);
  const url = normalizeUrl(input.url);

  const run = conn.transaction(() => {
    const row = conn.prepare(
      `SELECT pji.id, pji.job_id, pji.draft_id, pji.topic_id, pji.scheduled_at,
              pji.status, pji.post_id, pji.resolution_outcome,
              j.type as job_type, j.queue_version, j.status as job_status,
              d.topic_id as draft_topic_id, t.status as topic_status,
              p.draft_id as post_draft_id, p.scheduled_at as post_scheduled_at,
              p.cancelled_at as post_cancelled_at, p.published_at as post_published_at
       FROM publish_job_items pji
       JOIN jobs j ON j.id = pji.job_id
       JOIN drafts d ON d.id = pji.draft_id
       JOIN topics t ON t.id = pji.topic_id
       LEFT JOIN posts p ON p.id = pji.post_id
       WHERE pji.id = ?`
    ).get(itemId) as ResolutionRow | undefined;
    if (!row) throw new PublishResolutionError("발행 항목을 찾을 수 없습니다.", 404);

    if (row.resolution_outcome !== null) {
      if (row.resolution_outcome === input.outcome) {
        return { itemId, outcome: input.outcome, alreadyResolved: true };
      }
      throw new PublishResolutionError("이미 반대 결과로 확인된 발행 항목입니다.", 409);
    }
    if (row.status !== "uncertain") {
      throw new PublishResolutionError(`확인 필요 상태가 아닙니다 (현재: ${row.status}).`, 409);
    }
    if (
      row.job_type !== "publish.run" ||
      row.queue_version !== 1 ||
      !["failed", "cancelled"].includes(row.job_status)
    ) {
      throw new PublishResolutionError("발행 작업이 아직 종료되지 않았거나 올바른 배치가 아닙니다.", 409);
    }
    if (
      row.post_id === null ||
      row.post_draft_id !== row.draft_id ||
      row.draft_topic_id !== row.topic_id ||
      row.post_scheduled_at !== row.scheduled_at ||
      row.post_cancelled_at !== null ||
      row.post_published_at !== null ||
      row.topic_status !== "scheduled"
    ) {
      throw new PublishResolutionError("발행 의도, 초안, 주제 상태가 일치하지 않습니다.", 409);
    }

    if (input.outcome === "confirmed_scheduled") {
      const post = conn.prepare(
        `UPDATE posts
         SET tistory_url = COALESCE(?, tistory_url), scheduled_verified = 1,
             schedule_verification_detail = ?
         WHERE id = ? AND draft_id = ? AND cancelled_at IS NULL AND published_at IS NULL`
      ).run(url, `manual confirmed scheduled: ${note}`, row.post_id, row.draft_id);
      if (post.changes !== 1) throw new PublishResolutionError("활성 발행 의도를 갱신하지 못했습니다.", 409);
      const item = conn.prepare(
        `UPDATE publish_job_items
         SET status = 'scheduled', step = '수동 확인: 예약됨', progress = 100,
             tistory_url = COALESCE(?, tistory_url),
             resolution_outcome = 'confirmed_scheduled', resolution_note = ?,
             resolved_at = datetime('now'), resolved_by = 'local-operator',
             updated_at = datetime('now')
         WHERE id = ? AND status = 'uncertain' AND resolution_outcome IS NULL`
      ).run(url, note, itemId);
      if (item.changes !== 1) throw new PublishResolutionError("발행 항목이 이미 변경되었습니다.", 409);
    } else {
      const post = conn.prepare(
        `UPDATE posts
         SET cancelled_at = datetime('now'), schedule_verification_detail = ?
         WHERE id = ? AND draft_id = ? AND cancelled_at IS NULL AND published_at IS NULL`
      ).run(`manual confirmed absent: ${note}`, row.post_id, row.draft_id);
      if (post.changes !== 1) throw new PublishResolutionError("활성 발행 의도를 취소하지 못했습니다.", 409);
      const item = conn.prepare(
        `UPDATE publish_job_items
         SET status = 'cancelled', step = '수동 확인: 미등록', progress = 100,
             resolution_outcome = 'confirmed_absent', resolution_note = ?,
             resolved_at = datetime('now'), resolved_by = 'local-operator',
             updated_at = datetime('now')
         WHERE id = ? AND status = 'uncertain' AND resolution_outcome IS NULL`
      ).run(note, itemId);
      if (item.changes !== 1) throw new PublishResolutionError("발행 항목이 이미 변경되었습니다.", 409);
      transitionTopicStatus(conn as ReturnType<typeof db>, row.topic_id, "ready");
    }
    upsertExperimentSnapshot(conn, row.topic_id);
    return { itemId, outcome: input.outcome, alreadyResolved: false };
  });
  return run.immediate();
}

function normalizeUrl(value: string | null | undefined): string | null {
  if (value === undefined || value === null || value.trim() === "") return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error();
    return parsed.toString();
  } catch {
    throw new PublishResolutionError("URL은 유효한 http 또는 https 주소여야 합니다.", 400);
  }
}
