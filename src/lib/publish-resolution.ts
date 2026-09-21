import type Database from "better-sqlite3";
import { db } from "./db";
import { upsertExperimentSnapshot } from "./experiment-log";
import { transitionTopicStatus } from "./topic-state";

export type PublishResolutionOutcome = "confirmed_scheduled" | "confirmed_absent" | "confirmed_draft";

export interface ResolvePublishItemInput {
  outcome: PublishResolutionOutcome;
  note: string;
  url?: string | null;
  scheduledAt?: string | null;
  draftSequence?: number;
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
  mode: string;
  handoff_at: string | null;
  resolution_outcome: PublishResolutionOutcome | null;
  resolution_note: string | null;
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
  if (!["confirmed_scheduled", "confirmed_absent", "confirmed_draft"].includes(input.outcome)) {
    throw new PublishResolutionError("유효한 확인 결과가 필요합니다.", 400);
  }
  const note = typeof input.note === "string" ? input.note.trim() : "";
  if (!note) throw new PublishResolutionError("확인 메모가 필요합니다.", 400);
  if (note.startsWith("confirmed_draft: ")) {
    throw new PublishResolutionError("확인 메모에 내부 결과 접두사를 사용할 수 없습니다.", 400);
  }
  const url = normalizeUrl(input.url);

  const run = conn.transaction(() => {
    const row = conn.prepare(
      `SELECT pji.id, pji.job_id, pji.draft_id, pji.topic_id, pji.scheduled_at,
              pji.status, pji.post_id, pji.resolution_outcome, pji.resolution_note, pji.mode, pji.handoff_at,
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
      const outcome = row.resolution_outcome === "confirmed_scheduled" && row.resolution_note?.startsWith("confirmed_draft: ")
        ? "confirmed_draft" : row.resolution_outcome;
      if (outcome === input.outcome) {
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
      !["succeeded", "failed", "cancelled"].includes(row.job_status)
    ) {
      throw new PublishResolutionError("발행 작업이 아직 종료되지 않았거나 올바른 배치가 아닙니다.", 409);
    }
    if (row.draft_topic_id !== row.topic_id) {
      throw new PublishResolutionError("초안과 주제 상태가 일치하지 않습니다.", 409);
    }
    if (row.post_id === null) {
      if (row.topic_status !== "ready" || row.handoff_at !== null ||
          conn.prepare(`SELECT 1 FROM posts p JOIN drafts d ON d.id = p.draft_id
                        WHERE d.topic_id = ? AND p.cancelled_at IS NULL LIMIT 1`).get(row.topic_id) ||
          conn.prepare(`SELECT 1 FROM publish_job_items WHERE topic_id = ? AND id != ? AND (
                          status IN ('pending', 'running', 'submitting', 'uncertain') OR
                          (mode = 'draft' AND status = 'scheduled' AND handoff_at IS NULL)) LIMIT 1`)
            .get(row.topic_id, itemId)) {
        throw new PublishResolutionError("발행대기 상태가 아니거나 충돌하는 활성 글/발행 항목이 있습니다.", 409);
      }
      if (input.outcome === "confirmed_absent") {
        if (!note.includes("임시저장함과 글 목록 모두 확인: 해당 글 없음")) {
          throw new PublishResolutionError("임시저장함과 글 목록(예약/공개/비공개)을 모두 확인한 뒤 메모에 '임시저장함과 글 목록 모두 확인: 해당 글 없음'을 명시하세요.", 400);
        }
        conn.prepare(`UPDATE drafts SET tistory_draft_sequence = NULL WHERE id = ?`).run(row.draft_id);
      } else if (input.outcome === "confirmed_draft") {
        if (row.mode !== "draft" || !Number.isSafeInteger(input.draftSequence) || input.draftSequence! <= 0) {
          throw new PublishResolutionError("임시저장 모드 항목과 직접 확인한 유효한 임시저장 번호가 필요합니다.", 400);
        }
        if (conn.prepare("SELECT 1 FROM drafts WHERE tistory_draft_sequence = ? AND id != ? LIMIT 1")
          .get(input.draftSequence!, row.draft_id)) {
          throw new PublishResolutionError("해당 임시저장 번호가 다른 초안에 연결되어 있습니다.", 409);
        }
        conn.prepare("UPDATE drafts SET tistory_draft_sequence = ? WHERE id = ?").run(input.draftSequence!, row.draft_id);
      } else {
        if (row.mode !== "publish") {
          throw new PublishResolutionError("임시저장함에서 확인한 글은 '임시저장 확인' 후 인계 대기열에서 발행 처리하세요.", 409);
        }
        const scheduledAt = input.scheduledAt ? new Date(input.scheduledAt) : null;
        if (!url || !/^\/\d+\/?$/.test(new URL(url).pathname) || !scheduledAt || !Number.isFinite(scheduledAt.getTime()) ||
            !/(Z|[+-]\d{2}:\d{2})$/i.test(input.scheduledAt!.trim())) {
          throw new PublishResolutionError("발행 의도가 없는 복구 항목은 실제 글 URL과 확인한 예약/발행 시각(scheduledAt)이 모두 필요합니다.", 400);
        }
        if (conn.prepare("SELECT 1 FROM posts WHERE tistory_url = ? AND cancelled_at IS NULL LIMIT 1").get(url)) {
          throw new PublishResolutionError("해당 URL이 다른 활성 글에 연결되어 있습니다.", 409);
        }
        const post = conn.prepare(`INSERT INTO posts
          (draft_id, tistory_url, scheduled_at, created_at, published_at, scheduled_verified, schedule_verification_detail)
          VALUES (?, ?, ?, datetime('now'), NULL, 1, ?)`)
          .run(row.draft_id, url, scheduledAt.toISOString(), `manual restored schedule: ${note}`);
        conn.prepare("UPDATE publish_job_items SET post_id = ?, tistory_url = ?, scheduled_at = ? WHERE id = ?")
          .run(post.lastInsertRowid, url, scheduledAt.toISOString(), itemId);
        transitionTopicStatus(conn, row.topic_id, "scheduled");
        conn.prepare("UPDATE topics SET has_post_history = 1 WHERE id = ?").run(row.topic_id);
      }
      // The existing CHECK cannot store confirmed_draft. Preserve that distinction
      // in the audit note, including after normal handoff creates a post later.
      const draftSaved = input.outcome === "confirmed_draft";
      const changed = conn.prepare(`UPDATE publish_job_items SET status = ?, step = ?, progress = 100,
          resolution_outcome = ?, resolution_note = ?, resolved_at = datetime('now'),
          resolved_by = 'local-operator', cleared_at = NULL, finished_at = datetime('now'), updated_at = datetime('now')
          WHERE id = ? AND status = 'uncertain' AND resolution_outcome IS NULL`)
        .run(input.outcome === "confirmed_absent" ? "cancelled" : "scheduled",
          draftSaved ? "수동 확인: 임시저장 완료 - 발행 대기" : input.outcome === "confirmed_absent" ? "수동 확인: 임시저장함·글 목록 모두 없음" : "수동 확인: 예약됨",
          draftSaved ? "confirmed_scheduled" : input.outcome, draftSaved ? `confirmed_draft: ${note}` : note, itemId);
      if (changed.changes !== 1) throw new PublishResolutionError("발행 항목이 이미 변경되었습니다.", 409);
      upsertExperimentSnapshot(conn, row.topic_id);
      return { itemId, outcome: input.outcome, alreadyResolved: false };
    }
    if (input.outcome === "confirmed_draft") {
      throw new PublishResolutionError("발행 의도가 있는 항목은 임시저장으로 판정할 수 없습니다.", 409);
    }
    if (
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
      if (!note.includes("임시저장함과 글 목록 모두 확인: 해당 글 없음")) {
        throw new PublishResolutionError("메모에 '임시저장함과 글 목록 모두 확인: 해당 글 없음'을 명시하세요. 예약 목록만으로는 미등록을 판정할 수 없습니다.", 400);
      }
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
