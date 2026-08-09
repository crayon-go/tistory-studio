// 발행 바 화면 정리 — 끝난 배치가 남긴 잔여 표시를 치운다.
//
// 화면이 지저분해지는 경로는 두 개다:
//   1. 취소된 항목(cancelled) — 배치가 중단될 때마다 수십 개씩 쌓인다. 티스토리에
//      아무것도 보내지 않은 항목이라 되돌릴 외부 효과가 없다.
//   2. 확인 필요(uncertain) 1건 — `getActivePublishBatch()`가 "미해결 uncertain이 있는
//      가장 최근 job"을 활성 배치로 되살리기 때문에, 이 한 건이 나흘 지난 배치를 화면에
//      계속 붙잡아 두고 같은 배치의 취소 항목 수십 개까지 함께 끌고 온다.
//
// 그래서 '초기화'는 이 둘을 함께 치워야 실제로 화면이 깨끗해진다.
//
// ⚠️ 안전 규칙: 정리는 **표시만** 지우고 발행 의도(posts 행)는 건드리지 않는다.
//    uncertain은 "티스토리에 등록됐는지 우리가 모르는" 상태이므로, 활성 fence(cancelled_at
//    IS NULL AND published_at IS NULL)를 가진 항목은 사람 확인 없이 닫으면 안 된다 —
//    임의로 미등록 처리하면 실제로는 예약된 글을 다시 발행해 중복이 된다. 이런 항목은
//    dismissed로 세고 남겨 둔다. 사람이 '예약 확인 / 미등록 확인'으로 판정해야 한다.

import type Database from "better-sqlite3";
import { db } from "./db";

export interface PublishCleanupResult {
  // 화면에서 치운 취소 항목 수.
  cancelledCleared: number;
  // 사람 확인 없이 닫을 수 있어 정리한 확인 필요 항목 수(활성 fence가 없는 것만).
  uncertainCleared: number;
  // 활성 발행 의도가 남아 정리하지 않고 보류한 확인 필요 항목 수.
  uncertainKept: number;
}

/**
 * 종료된 배치가 남긴 취소·확인 필요 잔여 표시를 화면에서 치운다.
 *
 * `cleared_at`을 찍는 방식이라 이력은 DB에 그대로 남고 조회에서만 빠진다.
 * 진행 중인 배치의 항목과 활성 발행 의도가 걸린 uncertain은 건드리지 않는다.
 */
export function clearPublishLeftovers(conn: Database.Database = db()): PublishCleanupResult {
  const run = conn.transaction(() => {
    // 취소 항목: 종료된 배치 소속만. 실행 중 배치의 취소 항목은 진행 화면에 필요하다.
    const cancelled = conn.prepare(
      `UPDATE publish_job_items
          SET cleared_at = datetime('now'), updated_at = datetime('now')
        WHERE status = 'cancelled'
          AND cleared_at IS NULL
          AND EXISTS (
            SELECT 1 FROM jobs j
             WHERE j.id = publish_job_items.job_id
               AND j.status IN ('succeeded', 'failed', 'cancelled')
          )`
    ).run().changes;

    // 확인 필요 항목: 활성 발행 의도가 없는 것만 닫는다(위 안전 규칙).
    // post_id가 없거나, 그 post가 이미 취소/발행 확정된 항목 = 더 판정할 게 없는 잔여물.
    const uncertain = conn.prepare(
      `UPDATE publish_job_items
          SET cleared_at = datetime('now'), updated_at = datetime('now')
        WHERE status = 'uncertain'
          AND cleared_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM posts p
             WHERE p.id = publish_job_items.post_id
               AND p.cancelled_at IS NULL
               AND p.published_at IS NULL
          )`
    ).run().changes;

    const kept = conn.prepare(
      `SELECT COUNT(*) as count FROM publish_job_items pji
        WHERE pji.status = 'uncertain' AND pji.cleared_at IS NULL`
    ).get() as { count: number };

    return { cancelledCleared: cancelled, uncertainCleared: uncertain, uncertainKept: kept.count };
  });
  return run.immediate();
}
