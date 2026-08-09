// 임시저장 → 사람 발행 인계(handoff) 처리.
//
// 캡차 플래그가 켜진 계정에서는 자동 발행이 서버에서 막히므로(project_kakao_captcha)
// 자동화는 티스토리 임시저장함까지만 글을 만들어 넣는다. 사람이 관리자에서 그 글을
// 열어 예약 시각을 지정하고 발행 버튼을 눌러 캡차를 한 번 풀면, 여기서 그 결과를
// 앱 상태에 반영한다:
//
//   - 발행 완료(published): posts 행을 만들고 topic을 scheduled로 전환 → 이후 기존
//     RSS 검증(publish-verification)이 예약 시각이 지난 글을 published로 확정한다.
//   - 포기(discarded): 임시저장 항목만 닫고 topic은 ready에 남겨 다시 배치에 태운다.

import type Database from "better-sqlite3";
import { db } from "./db";
import { upsertExperimentSnapshot } from "./experiment-log";
import { transitionTopicStatus } from "./topic-state";

export type PublishHandoffOutcome = "published" | "discarded";

export interface CompleteHandoffInput {
  outcome: PublishHandoffOutcome;
  // 사람이 티스토리에서 실제로 지정한 예약(또는 발행) 시각. 미지정이면 앱이 계획한 시각을 쓴다.
  scheduledAt?: string | null;
  url?: string | null;
  note?: string | null;
}

export interface CompleteHandoffResult {
  itemId: number;
  outcome: PublishHandoffOutcome;
  postId: number | null;
  scheduledAt: string | null;
}

export class PublishHandoffError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409
  ) {
    super(message);
    this.name = "PublishHandoffError";
  }
}

interface HandoffRow {
  id: number;
  draft_id: number;
  topic_id: number;
  title: string;
  scheduled_at: string;
  status: string;
  mode: string;
  handoff_at: string | null;
  topic_status: string;
  draft_topic_id: number;
}

export function completePublishHandoff(
  itemId: number,
  input: CompleteHandoffInput,
  conn: Database.Database = db()
): CompleteHandoffResult {
  if (!Number.isInteger(itemId) || itemId <= 0) {
    throw new PublishHandoffError("유효한 발행 항목 ID가 필요합니다.", 400);
  }
  if (input.outcome !== "published" && input.outcome !== "discarded") {
    throw new PublishHandoffError("outcome은 published 또는 discarded여야 합니다.", 400);
  }
  const url = normalizeUrl(input.url);
  const note = (input.note ?? "").trim();

  const run = conn.transaction(() => {
    const row = conn.prepare(
      `SELECT pji.id, pji.draft_id, pji.topic_id, pji.title, pji.scheduled_at,
              pji.status, pji.mode, pji.handoff_at,
              t.status as topic_status, d.topic_id as draft_topic_id
       FROM publish_job_items pji
       JOIN drafts d ON d.id = pji.draft_id
       JOIN topics t ON t.id = pji.topic_id
       WHERE pji.id = ?`
    ).get(itemId) as HandoffRow | undefined;
    if (!row) throw new PublishHandoffError("발행 항목을 찾을 수 없습니다.", 404);
    if (row.mode !== "draft") {
      throw new PublishHandoffError("임시저장 모드 항목이 아닙니다.", 409);
    }
    if (row.handoff_at !== null) {
      throw new PublishHandoffError("이미 인계 처리된 항목입니다.", 409);
    }
    if (row.status !== "scheduled") {
      throw new PublishHandoffError(`임시저장 완료 상태가 아닙니다 (현재: ${row.status}).`, 409);
    }
    if (row.draft_topic_id !== row.topic_id) {
      throw new PublishHandoffError("초안과 주제가 일치하지 않습니다.", 409);
    }
    if (row.topic_status !== "ready") {
      throw new PublishHandoffError(`주제가 발행대기 상태가 아닙니다 (현재: ${row.topic_status}).`, 409);
    }

    const stamp = conn.prepare(
      `UPDATE publish_job_items
       SET handoff_at = datetime('now'), step = ?, updated_at = datetime('now')
       WHERE id = ? AND mode = 'draft' AND status = 'scheduled' AND handoff_at IS NULL`
    );

    if (input.outcome === "discarded") {
      if (stamp.run("임시저장 폐기 — 재발행 대기", itemId).changes !== 1) {
        throw new PublishHandoffError("발행 항목이 이미 변경되었습니다.", 409);
      }
      // topic은 ready 그대로 → 다음 배치에 다시 잡힌다. 임시저장 번호만 지운다.
      conn.prepare("UPDATE drafts SET tistory_draft_sequence = NULL WHERE id = ?").run(row.draft_id);
      return { itemId, outcome: input.outcome, postId: null, scheduledAt: null };
    }

    const scheduledAt = normalizeScheduledAt(input.scheduledAt) ?? row.scheduled_at;
    // 사람이 이미 티스토리에 등록을 마쳤으므로 예약글 기록을 만든다. 자동 발행 경로의
    // createSubmissionFence와 같은 모양이어야 예약 검증·측정 파이프라인이 그대로 돈다.
    const inserted = conn.prepare(
      `INSERT INTO posts
         (draft_id, tistory_url, scheduled_at, created_at, published_at,
          scheduled_verified, schedule_verification_detail)
       VALUES (?, ?, ?, datetime('now'), NULL, 1, ?)`
    ).run(
      row.draft_id,
      url,
      scheduledAt,
      note ? `manual draft handoff: ${note}` : "manual draft handoff"
    );
    const postId = Number(inserted.lastInsertRowid);
    if (stamp.run(`사람이 발행 완료(${scheduledAt})`, itemId).changes !== 1) {
      throw new PublishHandoffError("발행 항목이 이미 변경되었습니다.", 409);
    }
    conn.prepare(
      `UPDATE publish_job_items SET post_id = ?, tistory_url = COALESCE(?, tistory_url),
              scheduled_at = ?, updated_at = datetime('now')
       WHERE id = ?`
    ).run(postId, url, scheduledAt, itemId);
    transitionTopicStatus(conn as ReturnType<typeof db>, row.topic_id, "scheduled");
    conn.prepare("UPDATE topics SET has_post_history = 1 WHERE id = ?").run(row.topic_id);
    upsertExperimentSnapshot(conn, row.topic_id);
    return { itemId, outcome: input.outcome, postId, scheduledAt };
  });
  return run.immediate();
}

function normalizeScheduledAt(value: string | null | undefined): string | null {
  if (value === undefined || value === null || value.trim() === "") return null;
  const parsed = new Date(value.trim());
  if (Number.isNaN(parsed.getTime())) {
    throw new PublishHandoffError("예약 시각을 해석할 수 없습니다.", 400);
  }
  return parsed.toISOString();
}

function normalizeUrl(value: string | null | undefined): string | null {
  if (value === undefined || value === null || value.trim() === "") return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error();
    return parsed.toString();
  } catch {
    throw new PublishHandoffError("URL은 유효한 http 또는 https 주소여야 합니다.", 400);
  }
}
