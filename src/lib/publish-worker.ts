import type Database from "better-sqlite3";
import { withBodyImageSlots, type BodyImageSlot } from "./article-layout";
import { db } from "./db";
import { upsertExperimentSnapshot } from "./experiment-log";
import { getJob } from "./jobs";
import { NonRetryableJobError, type JobHandler, type JobHandlerContext } from "./job-worker";
import { classifyPublishFailure } from "./publish-failure";
import { ensureTistorySession } from "./ensure-tistory-session";
import { CAPTCHA_FLAG_MESSAGE, checkCaptchaFlag, type CaptchaFlagCheck } from "./tistory-captcha-flag";
import { verifyThumbnailSnapshot } from "./thumbnail-cache";
import type { PublishItemStatus, PublishUploadSnapshot } from "./publish-batch";
import {
  TistoryPublishError,
  saveDraftPost,
  uploadScheduledPost,
  type UploadParams,
  type UploadResult,
} from "./tistory-publish";
import { transitionTopicStatus } from "./topic-state";
import type { PublishMode } from "./db";

interface PublishWorkerItem {
  id: number;
  job_id: number;
  draft_id: number;
  topic_id: number;
  scheduled_at: string;
  payload: string;
  status: PublishItemStatus;
  post_id: number | null;
  mode: PublishMode;
}

export interface PublishWorkerDependencies {
  upload: (params: UploadParams) => Promise<UploadResult>;
  // 임시저장 모드 업로드 — 캡차 게이트를 타지 않는 `POST /manage/drafts` 경로.
  saveDraft: (params: UploadParams) => Promise<UploadResult>;
  // 발행 전 티스토리 세션 보장(없으면 자동 로그인). 테스트에서 주입 가능.
  ensureSession: (opts: { onStep?: (message: string) => void }) => Promise<{ ok: boolean; message: string }>;
  // 계정 캡차 플래그 프리플라이트. 브라우저를 띄우지 않고 1초 안에 끝난다.
  checkCaptcha: () => Promise<CaptchaFlagCheck>;
}

const defaultDependencies: PublishWorkerDependencies = {
  upload: uploadScheduledPost,
  saveDraft: saveDraftPost,
  ensureSession: ensureTistorySession,
  checkCaptcha: checkCaptchaFlag,
};

export function createPublishJobHandler(
  dependencies: Partial<PublishWorkerDependencies> = {}
): JobHandler {
  const merged: PublishWorkerDependencies = { ...defaultDependencies, ...dependencies };
  return async (context) => handlePublishJob(context, merged);
}

export const publishJobHandler = createPublishJobHandler();

async function handlePublishJob(
  context: JobHandlerContext,
  dependencies: PublishWorkerDependencies
): Promise<{ scheduled: number; failed: number; cancelled: number }> {
  const conn = db();
  recoverInterruptedItem(conn, context);
  let failed = 0;

  // 발행 Playwright 작업 전에 티스토리 세션을 보장한다(없으면 저장된 자격증명으로 자동 로그인).
  // 실패 시 배치를 진행하지 않고 재시도 불가 오류로 종료 — 세션 없이 항목을 태우지 않는다.
  const session = await dependencies.ensureSession({
    onStep: (message) => context.progress({
      current: 0,
      total: batchItemCount(conn, context.job.id),
      percent: 0,
      message,
      detail: { phase: "session" },
    }),
  });
  if (!session.ok) {
    // 항목을 하나도 시작하지 못했으므로 pending으로 남기면 안 된다. 남겨두면 readyRows가
    // 그 초안들을 영구히 제외해(중복 방지 조건) 다음 배치에 아무것도 안 잡힌다.
    cancelRemaining(conn, context.job.id, "세션 준비 실패로 배치 중단");
    throw new NonRetryableJobError(`티스토리 세션 준비 실패: ${session.message}`);
  }

  // 캡차 플래그가 켜져 있으면 발행 모드 항목은 하나도 등록되지 않는다(발행 버튼
  // 핸들러가 서버 응답을 보고 무조건 캡차 레이어를 띄움). 항목당 4분씩 태워 전부
  // 실패시키는 대신 배치 시작 시 한 번 확인해 즉시 중단한다. 판정 실패(null)면 막지 않는다.
  // 임시저장 모드는 캡차 게이트를 타지 않으므로 플래그와 무관하게 진행한다.
  if (hasPendingPublishModeItem(conn, context.job.id)) {
    const captcha = await dependencies.checkCaptcha();
    if (captcha.flagged === true) {
      cancelRemaining(conn, context.job.id, "캡차 플래그로 배치 중단");
      throw new NonRetryableJobError(`${CAPTCHA_FLAG_MESSAGE} (${captcha.detail})`);
    }
    if (captcha.flagged === null) {
      console.warn(`[publish] 캡차 플래그 확인 실패 — 그대로 진행합니다: ${captcha.detail}`);
    }
  }

  let processed = 0;
  for (;;) {
    if (context.signal.aborted) {
      settleInterruptedBatch(conn, context.job.id, isCancellationRequested(context.job.id));
      throw abortReason(context.signal);
    }
    const item = nextPendingItem(conn, context.job.id);
    if (!item) break;
    // 사람 패턴: 항목을 연속으로 빠르게 올리면 캡차가 걸린다. 두 번째 항목부터
    // 25~75초 랜덤 간격을 둔다(취소 신호에는 즉시 반응).
    if (processed > 0) {
      const delayMs = 25_000 + Math.floor((processed * 9301 + 49297) % 233280 / 233280 * 50_000);
      await interruptibleDelay(delayMs, context.signal);
      if (context.signal.aborted) {
        settleInterruptedBatch(conn, context.job.id, isCancellationRequested(context.job.id));
        throw abortReason(context.signal);
      }
    }
    processed++;
    if (!startItem(conn, context, item.id)) throw new Error("publish job lease was lost");

    const snapshot = parseSnapshot(item.payload);
    const draftMode = item.mode === "draft";
    const uploadController = new AbortController();
    let fenced = false;
    let postId: number | null = null;
    const interruptUpload = () => {
      if (!fenced) uploadController.abort(context.signal.reason);
    };
    context.signal.addEventListener("abort", interruptUpload, { once: true });

    try {
      assertNoRemoteDraft(conn, item.draft_id);
      await verifyThumbnailSnapshot(snapshot.thumbnailPath, snapshot.thumbnailHash);
      // 본문 삽화는 계획 이후 파일이 바뀌었으면 그 장만 뺀다 — 대표 이미지가
      // 유효한 이상 삽화 문제로 발행을 실패시킬 이유가 없다.
      const verifiedBodyImages = await filterVerifiedBodyImages(snapshot.bodyImages ?? []);
      const onProgress = (label: string, pct: number) => {
        updateItemProgress(conn, context, item.id, label, pct);
        context.progress({
          current: item.id,
          total: batchItemCount(conn, context.job.id),
          percent: batchPercent(conn, context.job.id),
          message: label,
          detail: { itemId: item.id, draftId: item.draft_id, label, pct },
        });
      };
      if (draftMode) {
        // Draft saving is a remote write too, but must not create a posts intent.
        const result = await dependencies.saveDraft({
          ...snapshot,
          bodyImages: verifiedBodyImages,
          scheduledAt: new Date(snapshot.scheduledAt),
          signal: uploadController.signal,
          onSubmissionStart: () => {
            uploadController.signal.throwIfAborted();
            createSubmissionFence(conn, context, item);
            fenced = true;
          },
          onProgress,
        });
        if (!fenced) throw new Error("임시저장 의도 기록 없이 티스토리 작업이 완료되었습니다.");
        confirmDraftSaved(conn, context, item, result);
      } else {
        const result = await dependencies.upload({
          ...snapshot,
          bodyImages: verifiedBodyImages,
          scheduledAt: new Date(snapshot.scheduledAt),
          signal: uploadController.signal,
          onSubmissionStart: () => {
            uploadController.signal.throwIfAborted();
            postId = createSubmissionFence(conn, context, item);
            fenced = true;
          },
          onProgress,
        });
        if (!fenced || postId === null) {
          throw new Error("발행 의도 기록 없이 티스토리 작업이 완료되었습니다.");
        }
        confirmScheduled(conn, context, item, postId, result);
      }
    } catch (error) {
      const message = errorMessage(error);
      // 티스토리가 발행을 '확실히 거부'한 경우(하루 50개 한도 등)는 글이 등록되지
      // 않은 것이 확실하다. fence를 찍었더라도 uncertain(사람 확인 필요)이 아니라
      // 명확한 failed로 처리하고 fence를 되돌린다. 한도 초과는 남은 항목도 모두
      // 같은 이유로 실패하므로 배치를 중단한다.
      if (error instanceof TistoryPublishError && error.rejected && !(draftMode && fenced)) {
        markRejected(conn, context, item, postId, error);
        cancelRemaining(conn, context.job.id, "발행 거부(한도 초과 등) 이후 중단");
        failed++;
        throw new NonRetryableJobError(`발행 거부: ${message}`);
      }
      if (fenced || postId !== null) {
        markUncertain(conn, context, item, postId, message);
        cancelRemaining(conn, context.job.id, "확인이 필요한 발행 이후 중단");
        throw new NonRetryableJobError(
          `${draftMode ? "임시저장" : "최종 발행"} 요청 후 결과를 확인하지 못했습니다: ${message}`
        );
      }
      if (context.signal.aborted || uploadController.signal.aborted) {
        settleInterruptedItem(conn, context, item.id, isCancellationRequested(context.job.id));
        throw abortReason(context.signal);
      }
      markFailed(conn, context, item, error);
      failed++;
    } finally {
      context.signal.removeEventListener("abort", interruptUpload);
    }
  }

  const counts = itemCounts(conn, context.job.id);
  if (failed > 0 || counts.failed > 0) {
    throw new NonRetryableJobError(`${counts.failed}개 발행 실패`);
  }
  return {
    scheduled: counts.scheduled,
    failed: counts.failed,
    cancelled: counts.cancelled,
  };
}

// 취소 신호에 즉시 반응하는 대기. 발행 항목 사이 사람 같은 간격에 쓴다.
function interruptibleDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function recoverInterruptedItem(conn: Database.Database, context: JobHandlerContext) {
  if (!conn.prepare("SELECT 1 FROM jobs WHERE id = ? AND status = 'running' AND lease_token = ?")
    .get(context.job.id, context.job.lease_token)) {
    throw new NonRetryableJobError("publish job lease was lost");
  }
  const submitting = conn.prepare(
    `SELECT id, post_id FROM publish_job_items
     WHERE job_id = ? AND (status = 'submitting' OR (status = 'running' AND post_id IS NOT NULL))`
  ).all(context.job.id) as { id: number; post_id: number | null }[];
  if (submitting.length > 0) {
    conn.transaction(() => {
      for (const item of submitting) {
        conn.prepare(
          `UPDATE publish_job_items SET status = 'uncertain', step = '결과 확인 필요', progress = 100,
                  error = COALESCE(error, '제출 중 worker lease가 종료되었습니다.'),
                  finished_at = datetime('now'), updated_at = datetime('now')
           WHERE id = ? AND status IN ('submitting', 'running')`
        ).run(item.id);
        if (item.post_id !== null) {
          conn.prepare(
            `UPDATE posts SET schedule_verification_detail = 'uncertain: worker lease expired during submission'
             WHERE id = ? AND cancelled_at IS NULL`
          ).run(item.post_id);
        }
      }
      cancelRemaining(conn, context.job.id, "이전 제출 결과 확인 필요");
    })();
    throw new NonRetryableJobError("제출 중 중단된 항목은 자동 재시도하지 않습니다.");
  }
  if (conn.prepare("SELECT 1 FROM publish_job_items WHERE job_id = ? AND status = 'uncertain' LIMIT 1")
    .get(context.job.id)) {
    cancelRemaining(conn, context.job.id, "이전 제출 결과 확인 필요");
    throw new NonRetryableJobError("결과가 불확실한 항목은 자동 재시도하지 않습니다.");
  }
  conn.prepare(
    `UPDATE publish_job_items SET status = 'pending', step = '재시도 대기', progress = 0,
            started_at = NULL, updated_at = datetime('now')
     WHERE job_id = ? AND status = 'running' AND post_id IS NULL`
  ).run(context.job.id);
}

function nextPendingItem(conn: Database.Database, jobId: number): PublishWorkerItem | null {
  return (conn.prepare(
    `SELECT id, job_id, draft_id, topic_id, scheduled_at, payload, status, post_id, mode
     FROM publish_job_items WHERE job_id = ? AND status = 'pending'
     ORDER BY position LIMIT 1`
  ).get(jobId) as PublishWorkerItem | undefined) ?? null;
}

// 이 배치에 자동 발행(publish) 모드 항목이 남아 있는지. 캡차 프리플라이트는 이때만 의미가 있다.
function hasPendingPublishModeItem(conn: Database.Database, jobId: number): boolean {
  const row = conn.prepare(
    `SELECT 1 FROM publish_job_items
     WHERE job_id = ? AND status = 'pending' AND mode = 'publish' LIMIT 1`
  ).get(jobId);
  return row !== undefined;
}

function startItem(conn: Database.Database, context: JobHandlerContext, itemId: number): boolean {
  const result = conn.prepare(
    `UPDATE publish_job_items SET status = 'running', step = '시작', progress = 0,
            started_at = COALESCE(started_at, datetime('now')), updated_at = datetime('now')
     WHERE id = ? AND status = 'pending'
       AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND status = 'running' AND lease_token = ?)`
  ).run(itemId, context.job.id, context.job.lease_token);
  context.heartbeat();
  return result.changes === 1;
}

function createSubmissionFence(
  conn: Database.Database,
  context: JobHandlerContext,
  item: PublishWorkerItem
): number | null {
  return conn.transaction(() => {
    assertNoRemoteDraft(conn, item.draft_id);
    const current = conn.prepare(
      `SELECT status FROM publish_job_items WHERE id = ? AND job_id = ?`
    ).get(item.id, context.job.id) as { status: PublishItemStatus } | undefined;
    const job = conn.prepare(
      `SELECT status, lease_token, cancel_requested_at_ms FROM jobs WHERE id = ?`
    ).get(context.job.id) as {
      status: string; lease_token: string | null; cancel_requested_at_ms: number | null;
    } | undefined;
    if (
      current?.status !== "running" ||
      job?.status !== "running" ||
      job.lease_token !== context.job.lease_token ||
      job.cancel_requested_at_ms !== null
    ) {
      throw new DOMException("발행 작업이 취소되었거나 lease를 잃었습니다.", "AbortError");
    }
    if (item.mode === "draft") {
      const updated = conn.prepare(
        `UPDATE publish_job_items SET status = 'submitting', step = '임시저장 요청',
                progress = 95, updated_at = datetime('now')
         WHERE id = ? AND status = 'running' AND post_id IS NULL`
      ).run(item.id);
      if (updated.changes !== 1) throw new Error("임시저장 항목 fence 기록 실패");
      return null;
    }
    const inserted = conn.prepare(
      `INSERT INTO posts
         (draft_id, tistory_url, scheduled_at, created_at, published_at,
          scheduled_verified, schedule_verification_detail)
       VALUES (?, NULL, ?, datetime('now'), NULL, 0, 'publishing')`
    ).run(item.draft_id, item.scheduled_at);
    const postId = Number(inserted.lastInsertRowid);
    const updated = conn.prepare(
      `UPDATE publish_job_items SET status = 'submitting', step = '최종 발행 요청',
              progress = 95, post_id = ?, updated_at = datetime('now')
       WHERE id = ? AND status = 'running'`
    ).run(postId, item.id);
    if (updated.changes !== 1) throw new Error("발행 항목 fence 기록 실패");
    transitionTopicStatus(conn, item.topic_id, "scheduled");
    conn.prepare("UPDATE topics SET has_post_history = 1 WHERE id = ?").run(item.topic_id);
    upsertExperimentSnapshot(conn, item.topic_id);
    return postId;
  })();
}

function assertNoRemoteDraft(conn: Database.Database, draftId: number) {
  const row = conn.prepare("SELECT tistory_draft_sequence FROM drafts WHERE id = ?").get(draftId) as
    { tistory_draft_sequence: number | null } | undefined;
  if (row?.tistory_draft_sequence !== null && row?.tistory_draft_sequence !== undefined) {
    throw new NonRetryableJobError("원격 임시저장 번호가 남아 있습니다. 결과를 확인하기 전에는 다시 저장하거나 발행할 수 없습니다.");
  }
}

function confirmScheduled(
  conn: Database.Database,
  context: JobHandlerContext,
  item: PublishWorkerItem,
  postId: number,
  result: UploadResult
) {
  const updated = conn.transaction(() => {
    conn.prepare(
      `UPDATE posts SET tistory_url = ?, scheduled_verified = ?, schedule_verification_detail = ?
       WHERE id = ? AND cancelled_at IS NULL`
    ).run(
      result.url ?? null,
      result.verifiedInList ? 1 : 0,
      result.verifiedInList
        ? result.verifiedScheduledAtText ?? "관리자 목록 확인"
        : result.verificationError ?? "예약 결과 확인 필요",
      postId
    );
    const itemUpdate = conn.prepare(
      `UPDATE publish_job_items SET status = 'scheduled', step = '완료', progress = 100,
              tistory_url = ?, error = NULL, finished_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ? AND job_id = ? AND status = 'submitting' AND post_id = ?
         AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND status = 'running' AND lease_token = ?)`
    ).run(result.url ?? null, item.id, context.job.id, postId, context.job.id, context.job.lease_token);
    upsertExperimentSnapshot(conn, item.topic_id);
    return itemUpdate.changes;
  })();
  if (updated !== 1) throw new Error("발행 완료 상태를 저장하지 못했습니다.");
}

// 임시저장 성공: 티스토리 임시저장함에 글이 들어갔다. 아직 발행된 게 아니므로
// posts 행도, topic 상태 전환도 하지 않는다(topic은 'ready'에 머무름). 항목은
// status='scheduled' + mode='draft' + handoff_at IS NULL = "사람 발행 대기"로 남고,
// 사람이 실제로 발행한 뒤 handoff API가 posts 행과 topic 전환을 처리한다.
function confirmDraftSaved(
  conn: Database.Database,
  context: JobHandlerContext,
  item: PublishWorkerItem,
  result: UploadResult
) {
  const sequence = result.draftSequence ?? null;
  if (sequence === null || !Number.isSafeInteger(sequence) || sequence <= 0) {
    throw new Error("임시저장 번호를 확인하지 못했습니다.");
  }
  conn.transaction(() => {
    conn.prepare("UPDATE drafts SET tistory_draft_sequence = ? WHERE id = ?").run(sequence, item.draft_id);
    const changes = conn.prepare(
      `UPDATE publish_job_items
       SET status = 'scheduled', step = ?, progress = 100, error = NULL,
           finished_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ? AND job_id = ? AND status = 'submitting' AND mode = 'draft'
         AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND status = 'running' AND lease_token = ?)`
    ).run(
      `임시저장 완료(#${sequence}) — 발행 대기`,
      item.id,
      context.job.id,
      context.job.id,
      context.job.lease_token
    ).changes;
    if (changes !== 1) throw new Error("임시저장 완료 상태를 저장하지 못했습니다.");
  })();
}

function markUncertain(
  conn: Database.Database,
  context: JobHandlerContext,
  item: PublishWorkerItem,
  postId: number | null,
  message: string
) {
  conn.transaction(() => {
    conn.prepare(
      `UPDATE publish_job_items SET status = 'uncertain', step = '결과 확인 필요', progress = 100,
              error = ?, finished_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ? AND job_id = ? AND status = 'submitting'`
    ).run(message, item.id, context.job.id);
    if (postId !== null) {
      conn.prepare(
        `UPDATE posts SET schedule_verification_detail = ? WHERE id = ? AND cancelled_at IS NULL`
      ).run(`uncertain: ${message}`, postId);
    }
  })();
}

function markFailed(
  conn: Database.Database,
  context: JobHandlerContext,
  item: PublishWorkerItem,
  error: unknown
) {
  const message = errorMessage(error);
  const diagnosticsDir = error instanceof TistoryPublishError ? error.diagnosticsDir : null;
  conn.transaction(() => {
    conn.prepare(
      `UPDATE publish_job_items SET status = 'failed', step = '실패', progress = 100,
              diagnostics_dir = ?, error = ?, finished_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ? AND job_id = ? AND status = 'running'`
    ).run(diagnosticsDir, message, item.id, context.job.id);
    conn.prepare(
      `INSERT INTO publish_failures
         (draft_id, topic_id, scheduled_at, failure_type, diagnostics_dir, error)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      item.draft_id,
      item.topic_id,
      item.scheduled_at,
      classifyPublishFailure(message),
      diagnosticsDir,
      message
    );
  })();
}

// 발행이 확실히 거부된(등록되지 않은) 항목: fence로 만든 post를 취소하고,
// topic을 ready로 되돌린 뒤 항목을 failed로 확정한다. markUncertain과 달리
// 사람의 육안 확인이 필요 없다(등록 안 된 것이 확실하므로 재발행하면 된다).
function markRejected(
  conn: Database.Database,
  context: JobHandlerContext,
  item: PublishWorkerItem,
  postId: number | null,
  error: TistoryPublishError
) {
  const message = error.message;
  conn.transaction(() => {
    if (postId !== null) {
      conn.prepare(
        `UPDATE posts SET cancelled_at = datetime('now'),
                schedule_verification_detail = ?
         WHERE id = ? AND cancelled_at IS NULL AND published_at IS NULL`
      ).run(`rejected: ${message}`, postId);
    }
    conn.prepare(
      `UPDATE publish_job_items SET status = 'failed', step = '발행 거부', progress = 100,
              diagnostics_dir = ?, error = ?, finished_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ? AND job_id = ? AND status IN ('running', 'submitting')`
    ).run(error.diagnosticsDir, message, item.id, context.job.id);
    conn.prepare(
      `INSERT INTO publish_failures
         (draft_id, topic_id, scheduled_at, failure_type, diagnostics_dir, error)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(item.draft_id, item.topic_id, item.scheduled_at, classifyPublishFailure(message), error.diagnosticsDir, message);
    // 등록 안 됐으므로 재발행 가능하도록 ready로 되돌린다.
    transitionTopicStatus(conn, item.topic_id, "ready");
    upsertExperimentSnapshot(conn, item.topic_id);
  })();
}

function updateItemProgress(
  conn: Database.Database,
  context: JobHandlerContext,
  itemId: number,
  step: string,
  progress: number
) {
  conn.prepare(
    `UPDATE publish_job_items SET step = ?, progress = ?, updated_at = datetime('now')
     WHERE id = ? AND status IN ('running', 'submitting')
       AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND status = 'running' AND lease_token = ?)`
  ).run(step, Math.max(0, Math.min(100, Math.round(progress))), itemId, context.job.id, context.job.lease_token);
}

function settleInterruptedBatch(conn: Database.Database, jobId: number, cancelled: boolean) {
  if (cancelled) cancelRemaining(conn, jobId, "사용자 취소");
}

function settleInterruptedItem(
  conn: Database.Database,
  context: JobHandlerContext,
  itemId: number,
  cancelled: boolean
) {
  if (cancelled) {
    conn.prepare(
      `UPDATE publish_job_items SET status = 'cancelled', step = '취소됨', progress = 100,
              finished_at = datetime('now'), updated_at = datetime('now')
       WHERE job_id = ? AND status IN ('pending', 'running') AND post_id IS NULL`
    ).run(context.job.id);
  } else {
    conn.prepare(
      `UPDATE publish_job_items SET status = 'pending', step = 'worker 재시작 대기', progress = 0,
              started_at = NULL, updated_at = datetime('now')
       WHERE id = ? AND job_id = ? AND status = 'running' AND post_id IS NULL`
    ).run(itemId, context.job.id);
  }
}

function cancelRemaining(conn: Database.Database, jobId: number, reason: string) {
  conn.prepare(
    `UPDATE publish_job_items SET status = 'cancelled', step = ?, progress = 100,
            finished_at = datetime('now'), updated_at = datetime('now')
     WHERE job_id = ? AND status = 'pending'`
  ).run(reason, jobId);
}

function isCancellationRequested(jobId: number): boolean {
  return getJob(jobId)?.cancel_requested_at_ms !== null;
}

function batchItemCount(conn: Database.Database, jobId: number): number {
  return (conn.prepare("SELECT COUNT(*) AS count FROM publish_job_items WHERE job_id = ?")
    .get(jobId) as { count: number }).count;
}

function batchPercent(conn: Database.Database, jobId: number): number {
  const row = conn.prepare(
    `SELECT COALESCE(AVG(CASE WHEN status IN ('scheduled','failed','cancelled','uncertain')
             THEN 100 ELSE progress END), 0) AS percent
     FROM publish_job_items WHERE job_id = ?`
  ).get(jobId) as { percent: number };
  return Math.round(row.percent);
}

function itemCounts(conn: Database.Database, jobId: number) {
  const rows = conn.prepare(
    `SELECT status, COUNT(*) AS count FROM publish_job_items WHERE job_id = ? GROUP BY status`
  ).all(jobId) as { status: PublishItemStatus; count: number }[];
  const counts = { scheduled: 0, failed: 0, cancelled: 0 };
  for (const row of rows) {
    if (row.status === "scheduled") counts.scheduled = row.count;
    if (row.status === "failed") counts.failed = row.count;
    if (row.status === "cancelled") counts.cancelled = row.count;
  }
  return counts;
}

// 계획 시점 해시와 일치하는 삽화만 남긴다.
// 삽화는 발행 필수 요소가 아니므로 불일치·유실은 제외로 처리하고 로그만 남긴다.
async function filterVerifiedBodyImages(
  images: { path: string; alt: string; hash: string; slot?: BodyImageSlot }[]
): Promise<{ path: string; alt: string; slot: BodyImageSlot }[]> {
  const verified: { path: string; alt: string; slot: BodyImageSlot }[] = [];
  for (const image of withBodyImageSlots(images)) {
    try {
      await verifyThumbnailSnapshot(image.path, image.hash);
      verified.push({ path: image.path, alt: image.alt, slot: image.slot });
    } catch (error) {
      console.warn(`[publish] 본문 삽화 제외 (${image.path}): ${errorMessage(error)}`);
    }
  }
  return verified;
}

function parseSnapshot(value: string): PublishUploadSnapshot {
  const parsed = JSON.parse(value) as Partial<PublishUploadSnapshot>;
  if (
    !parsed.title ||
    !parsed.html ||
    !parsed.scheduledAt ||
    !parsed.thumbnailPath ||
    !parsed.thumbnailHash ||
    !parsed.imageAlt ||
    !Array.isArray(parsed.tags)
  ) {
    throw new NonRetryableJobError("invalid publish item payload");
  }
  return parsed as PublishUploadSnapshot;
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("worker shutdown", "AbortError");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
