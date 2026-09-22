import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { db } from "./db";
import {
  enqueueJob,
  getJob,
  requestJobCancellation,
  retryJob,
  type CancellationResult,
  type JobProgress,
  type JobRecord,
} from "./jobs";
import { postIdFromUrl, rewritePostIdFromUrl } from "./post-edit-rewrite";
import { computeMeasureDueAt } from "./rewrite-effect";

export const REWRITE_SUGGEST_JOB_TYPE = "rewrite.suggest";
export const REWRITE_APPLY_JOB_TYPE = "rewrite.apply";
export const REWRITE_MEASURE_JOB_TYPE = "rewrite.measure";
export const TISTORY_WRITE_RESOURCE = "tistory.write";
export const REWRITE_JOB_TYPES = new Set([
  REWRITE_SUGGEST_JOB_TYPE,
  REWRITE_APPLY_JOB_TYPE,
  REWRITE_MEASURE_JOB_TYPE,
]);

export type RewriteApplyState =
  | "prepared"
  | "submitting"
  | "applied"
  | "uncertain"
  | "confirmed_absent"
  | "cancelled";

export interface RewriteApplyAttempt {
  id: number;
  task_id: number | null;
  job_id: number | null;
  page: string;
  post_id: number;
  suggestion_revision: number;
  suggested_title: string;
  suggested_meta: string | null;
  suggested_intro: string | null;
  baseline_clicks: number;
  baseline_impressions: number;
  baseline_ctr: number | null;
  baseline_position: number | null;
  state: RewriteApplyState;
  submission_token: string | null;
  apply_result: string | null;
  diagnostics_dir: string | null;
  last_error: string | null;
  applied_at: string | null;
  measure_due_at: string | null;
  measured_at: string | null;
  resolution_outcome: "confirmed_applied" | "confirmed_absent" | null;
}

export interface RewriteJobView {
  id: number;
  type: string;
  status: JobRecord["status"];
  progress: JobProgress | null;
  error: string | null;
  cancelRequested: boolean;
  attempts: number;
  maxAttempts: number;
  result: unknown;
  applyAttempt: RewriteApplyAttempt | null;
}

export class RewriteJobError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
  }
}

function requireRewriteTarget(page: string, expectedPostId?: number): number {
  const postId = rewritePostIdFromUrl(page);
  if (postId === null || (expectedPostId !== undefined && expectedPostId !== postId)) {
    throw new RewriteJobError("Rewrite target must be an article on the configured TISTORY_BLOG_URL with a matching post ID.", 400);
  }
  return postId;
}

export function hasUnresolvedRewriteForPost(
  conn: Database.Database,
  page: string,
  postId = postIdFromUrl(page)
): boolean {
  // The editor writes to the configured blog by remote post ID, including URL aliases.
  return Boolean(conn.prepare(
    `SELECT 1 FROM rewrite_apply_attempts
     WHERE state IN ('submitting', 'uncertain') AND (post_id = ? OR page = ?)
     LIMIT 1`
  ).get(postId, page));
}

export function enqueueRewriteSuggest(
  taskId: number,
  facts: string | null
): { job: JobRecord; inserted: boolean } {
  const conn = db();
  return conn.transaction(() => {
    const task = conn.prepare("SELECT id, page FROM content_refresh_tasks WHERE id = ?").get(taskId) as
      { id: number; page: string } | undefined;
    if (!task) throw new RewriteJobError("작업을 찾을 수 없습니다.", 404);
    requireRewriteTarget(task.page);
    const queued = enqueueJob(REWRITE_SUGGEST_JOB_TYPE, { taskId, facts }, {
      idempotencyKey: `rewrite:suggest:${taskId}`,
      maxAttempts: 3,
    });
    conn.prepare(
      `UPDATE content_refresh_tasks SET suggest_job_id = ?,
         status = CASE WHEN status = 'queued' THEN 'in_progress' ELSE status END,
         updated_at = datetime('now') WHERE id = ?`
    ).run(queued.job.id, taskId);
    return queued;
  }).immediate();
}

export function enqueueRewriteApply(taskId: number): {
  job: JobRecord;
  attempt: RewriteApplyAttempt;
  inserted: boolean;
} {
  const conn = db();
  return conn.transaction(() => {
    const task = conn.prepare(
      `SELECT id, page, clicks, impressions, ctr, position, suggested_title,
              suggested_meta, suggested_intro, suggestion_revision, latest_apply_attempt_id
       FROM content_refresh_tasks WHERE id = ?`
    ).get(taskId) as {
      id: number; page: string; clicks: number; impressions: number; ctr: number; position: number;
      suggested_title: string | null; suggested_meta: string | null; suggested_intro: string | null;
      suggestion_revision: number; latest_apply_attempt_id: number | null;
    } | undefined;
    if (!task) throw new RewriteJobError("작업을 찾을 수 없습니다.", 404);
    const postId = requireRewriteTarget(task.page);
    if (!task.suggested_title?.trim()) {
      throw new RewriteJobError("먼저 개선안을 생성하세요.", 400);
    }
    if (hasUnresolvedRewriteForPost(conn, task.page, postId)) {
      throw new RewriteJobError("이전 수정 결과를 먼저 수동 확인하세요.", 409);
    }

    const existing = conn.prepare(
      `SELECT * FROM rewrite_apply_attempts
       WHERE task_id = ? AND suggestion_revision = ?
       ORDER BY id DESC LIMIT 1`
    ).get(taskId, task.suggestion_revision) as RewriteApplyAttempt | undefined;
    if (existing) {
      requireRewriteTarget(existing.page, existing.post_id);
      const job = existing.job_id ? getJob(existing.job_id) : null;
      if (job && ["pending", "running"].includes(job.status)) {
        return { job, attempt: existing, inserted: false };
      }
      if (existing.state === "uncertain" || existing.state === "submitting") {
        throw new RewriteJobError("이전 수정 결과를 먼저 수동 확인하세요.", 409);
      }
      if (existing.state === "applied") {
        throw new RewriteJobError("이 개선안은 이미 적용되었습니다.", 409);
      }
      if (job) {
        const retried = retryRewriteJob(job.id);
        return { job: retried, attempt: getRewriteJobView(retried.id)!.applyAttempt!, inserted: true };
      }
      // Retire orphaned prepared work to release the partial active-revision index.
      conn.prepare(
        `UPDATE rewrite_apply_attempts SET state = 'cancelled', updated_at = datetime('now')
         WHERE id = ? AND state = 'prepared'`
      ).run(existing.id);
    }

    const insertedAttempt = conn.prepare(
      `INSERT INTO rewrite_apply_attempts
         (task_id, page, post_id, suggestion_revision, suggested_title, suggested_meta,
          suggested_intro, baseline_clicks, baseline_impressions, baseline_ctr, baseline_position)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      task.id, task.page, postId, task.suggestion_revision, task.suggested_title,
      task.suggested_meta, task.suggested_intro, task.clicks, task.impressions, task.ctr, task.position
    );
    const attemptId = Number(insertedAttempt.lastInsertRowid);
    const queued = enqueueJob(REWRITE_APPLY_JOB_TYPE, { attemptId }, {
      idempotencyKey: `rewrite:apply:${taskId}:${task.suggestion_revision}`,
      maxAttempts: 3,
      resourceKey: TISTORY_WRITE_RESOURCE,
    });
    if (!queued.inserted) throw new RewriteJobError("Active rewrite job has no matching attempt.", 409);
    conn.prepare("UPDATE rewrite_apply_attempts SET job_id = ? WHERE id = ?")
      .run(queued.job.id, attemptId);
    conn.prepare(
      `UPDATE content_refresh_tasks SET latest_apply_attempt_id = ?, status = 'in_progress',
         apply_result = NULL, updated_at = datetime('now') WHERE id = ?`
    ).run(attemptId, taskId);
    return { job: queued.job, attempt: getRewriteApplyAttempt(attemptId, conn)!, inserted: true };
  }).immediate();
}

export function enqueueRewriteMeasurement(nowMs = Date.now()) {
  return enqueueJob(REWRITE_MEASURE_JOB_TYPE, { limit: 20 }, {
    idempotencyKey: REWRITE_MEASURE_JOB_TYPE,
    maxAttempts: 3,
    availableAtMs: nowMs,
  });
}

export function getRewriteApplyAttempt(
  id: number,
  conn: Database.Database = db()
): RewriteApplyAttempt | null {
  return (conn.prepare("SELECT * FROM rewrite_apply_attempts WHERE id = ?").get(id) as
    | RewriteApplyAttempt
    | undefined) ?? null;
}

export function getRewriteJobView(id: number): RewriteJobView | null {
  const job = getJob(id);
  if (!job || !REWRITE_JOB_TYPES.has(job.type) || job.queue_version !== 1) return null;
  const attempt = job.type === REWRITE_APPLY_JOB_TYPE
    ? (db().prepare("SELECT * FROM rewrite_apply_attempts WHERE job_id = ?").get(id) as RewriteApplyAttempt | undefined) ?? null
    : null;
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    progress: parseJson<JobProgress>(job.progress),
    error: job.error,
    cancelRequested: job.cancel_requested_at_ms !== null,
    attempts: job.attempts,
    maxAttempts: job.max_attempts,
    result: parseJson(job.result),
    applyAttempt: attempt,
  };
}

export function cancelRewriteJob(id: number): CancellationResult {
  const view = getRewriteJobView(id);
  if (!view) return "not_found";
  if (view.applyAttempt && ["submitting", "uncertain", "applied"].includes(view.applyAttempt.state)) {
    return "terminal";
  }
  const result = requestJobCancellation(id, "사용자가 리라이트 작업을 취소했습니다.");
  if (result === "cancelled" && view.applyAttempt) {
    db().prepare(
      `UPDATE rewrite_apply_attempts SET state = 'cancelled', updated_at = datetime('now')
       WHERE id = ? AND state = 'prepared'`
    ).run(view.applyAttempt.id);
  }
  return result;
}

export function retryRewriteJob(id: number): JobRecord {
  const conn = db();
  return conn.transaction(() => {
    const view = getRewriteJobView(id);
    if (!view) throw new RewriteJobError("작업을 찾을 수 없습니다.", 404);
    if (view.type === REWRITE_APPLY_JOB_TYPE) {
      if (!view.applyAttempt) throw new RewriteJobError("수정 시도를 찾을 수 없습니다.", 404);
      requireRewriteTarget(view.applyAttempt.page, view.applyAttempt.post_id);
      // Detached attempts are audit history, not permission to revive a deleted task.
      if (!conn.prepare("SELECT 1 FROM content_refresh_tasks WHERE id = ?").get(view.applyAttempt.task_id)) {
        throw new RewriteJobError("Source refresh task no longer exists.", 404);
      }
    }
    if (view.type === REWRITE_SUGGEST_JOB_TYPE) {
      const payload = parseJson<{ taskId?: unknown }>(getJob(id)?.payload ?? null);
      const task = db().prepare("SELECT page FROM content_refresh_tasks WHERE id = ?")
        .get(Number(payload?.taskId)) as { page: string } | undefined;
      if (!task) throw new RewriteJobError("작업을 찾을 수 없습니다.", 404);
      requireRewriteTarget(task.page);
    }
    if (view.applyAttempt && !["prepared", "cancelled", "confirmed_absent"].includes(view.applyAttempt.state)) {
      throw new RewriteJobError("외부 수정 결과를 확인하기 전에는 재시도할 수 없습니다.", 409);
    }
    if (view.applyAttempt && hasUnresolvedRewriteForPost(db(), view.applyAttempt.page, view.applyAttempt.post_id)) {
      throw new RewriteJobError("이전 수정 결과를 먼저 수동 확인하세요.", 409);
    }
    if (view.applyAttempt && conn.prepare(
      `SELECT 1 FROM rewrite_apply_attempts
       WHERE task_id = ? AND suggestion_revision = ? AND state = 'applied' LIMIT 1`
    ).get(view.applyAttempt.task_id, view.applyAttempt.suggestion_revision)) {
      throw new RewriteJobError("This suggestion revision has already been applied.", 409);
    }
    const retried = retryJob(id);
    if (view.type === REWRITE_SUGGEST_JOB_TYPE) {
      const payload = parseJson<{ taskId?: unknown }>(retried.payload);
      const taskId = Number(payload?.taskId);
      if (Number.isInteger(taskId) && taskId > 0) {
        db().prepare(
          `UPDATE content_refresh_tasks SET suggest_job_id = ?, status = 'in_progress',
             updated_at = datetime('now') WHERE id = ?`
        ).run(retried.id, taskId);
      }
    }
    if (view.applyAttempt) {
      const boundAttempt = getRewriteJobView(retried.id)?.applyAttempt;
      if (boundAttempt) {
        requireRewriteTarget(boundAttempt.page, boundAttempt.post_id);
        if (parseJson<{ attemptId?: unknown }>(retried.payload)?.attemptId !== boundAttempt.id) {
          throw new RewriteJobError("Retry job payload does not match its attempt.", 409);
        }
        return retried;
      }
      if (parseJson<{ attemptId?: unknown }>(retried.payload)?.attemptId !== view.applyAttempt.id) {
        throw new RewriteJobError("Retry job payload does not match its source attempt.", 409);
      }
      // A feature retry gets a new identity; the original submission and resolution stay intact.
      // Only prepared work needs retiring to release the partial active-revision index.
      conn.prepare(
        `UPDATE rewrite_apply_attempts SET state = 'cancelled', updated_at = datetime('now')
         WHERE id = ? AND state = 'prepared'`
      ).run(view.applyAttempt.id);
      const inserted = conn.prepare(
        `INSERT INTO rewrite_apply_attempts
           (job_id, task_id, page, post_id, suggestion_revision, suggested_title, suggested_meta,
            suggested_intro, baseline_clicks, baseline_impressions, baseline_ctr, baseline_position)
         SELECT ?, task_id, page, post_id, suggestion_revision, suggested_title, suggested_meta,
                suggested_intro, baseline_clicks, baseline_impressions, baseline_ctr, baseline_position
         FROM rewrite_apply_attempts WHERE id = ?`
      ).run(retried.id, view.applyAttempt.id);
      const attemptId = Number(inserted.lastInsertRowid);
      const rebound = conn.prepare(
        `UPDATE jobs SET payload = ?, updated_at = datetime('now')
         WHERE id = ? AND status = 'pending' AND attempts = 0 AND retry_of_id = ? AND payload = ?`
      ).run(JSON.stringify({ attemptId }), retried.id, id, retried.payload);
      if (rebound.changes !== 1) throw new RewriteJobError("Retry job cannot be rebound to a new attempt.", 409);
      conn.prepare(
        `UPDATE content_refresh_tasks SET latest_apply_attempt_id = ?, status = 'in_progress',
           apply_result = NULL, updated_at = datetime('now') WHERE id = ?`
      ).run(attemptId, view.applyAttempt.task_id);
      return getJob(retried.id)!;
    }
    return retried;
  }).immediate();
}

export function createApplySubmissionFence(
  attemptId: number,
  jobId: number,
  leaseToken: string,
  conn: Database.Database = db()
): string {
  return conn.transaction(() => {
    const job = conn.prepare(
      `SELECT status, lease_token, cancel_requested_at_ms, resource_key
       FROM jobs WHERE id = ?`
    ).get(jobId) as {
      status: string; lease_token: string | null; cancel_requested_at_ms: number | null; resource_key: string | null;
    } | undefined;
    const resource = conn.prepare(
      `SELECT lease_token FROM job_resource_leases WHERE resource_key = ? AND job_id = ?`
    ).get(TISTORY_WRITE_RESOURCE, jobId) as { lease_token: string } | undefined;
    if (
      job?.status !== "running" || job.lease_token !== leaseToken ||
      job.cancel_requested_at_ms !== null || job.resource_key !== TISTORY_WRITE_RESOURCE ||
      resource?.lease_token !== leaseToken
    ) {
      throw new DOMException("수정 작업이 취소되었거나 lease를 잃었습니다.", "AbortError");
    }
    const attempt = getRewriteApplyAttempt(attemptId, conn);
    if (!attempt || attempt.job_id !== jobId || attempt.state !== "prepared") {
      throw new RewriteJobError("수정 제출 fence 기록에 실패했습니다.", 409);
    }
    requireRewriteTarget(attempt.page, attempt.post_id);
    if (hasUnresolvedRewriteForPost(conn, attempt.page, attempt.post_id)) {
      throw new RewriteJobError("이전 수정 결과를 먼저 수동 확인하세요.", 409);
    }
    const token = randomUUID();
    const updated = conn.prepare(
      `UPDATE rewrite_apply_attempts SET state = 'submitting', submission_token = ?,
         submission_started_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ? AND job_id = ? AND state = 'prepared'`
    ).run(token, attemptId, jobId);
    if (updated.changes !== 1) throw new RewriteJobError("수정 제출 fence 기록에 실패했습니다.", 409);
    return token;
  }).immediate();
}

export function finalizeAppliedAttempt(
  attemptId: number,
  submissionToken: string,
  result: unknown,
  conn: Database.Database = db()
) {
  conn.transaction(() => {
    const attempt = getRewriteApplyAttempt(attemptId, conn);
    if (!attempt || attempt.submission_token !== submissionToken || !["submitting", "uncertain"].includes(attempt.state)) {
      throw new RewriteJobError("수정 완료 상태를 저장하지 못했습니다.", 409);
    }
    const appliedAt = new Date().toISOString();
    const dueAt = computeMeasureDueAt(appliedAt);
    const updated = conn.prepare(
      `UPDATE rewrite_apply_attempts SET state = 'applied', apply_result = ?, last_error = NULL,
         applied_at = ?, measure_due_at = ?, updated_at = datetime('now')
       WHERE id = ? AND submission_token = ? AND state IN ('submitting','uncertain')`
    ).run(JSON.stringify(result), appliedAt, dueAt, attemptId, submissionToken);
    if (updated.changes !== 1) throw new RewriteJobError("수정 완료 상태가 이미 변경되었습니다.", 409);
    finalizeTaskAndHistory(conn, { ...attempt, applied_at: appliedAt, measure_due_at: dueAt }, result);
  }).immediate();
}

export function markApplyUncertain(
  attemptId: number,
  submissionToken: string,
  message: string,
  diagnosticsDir: string | null,
  conn: Database.Database = db()
) {
  conn.prepare(
    `UPDATE rewrite_apply_attempts SET state = 'uncertain', last_error = ?, diagnostics_dir = ?,
       updated_at = datetime('now')
     WHERE id = ? AND submission_token = ? AND state = 'submitting'`
  ).run(message, diagnosticsDir, attemptId, submissionToken);
}

export function resolveRewriteApplyAttempt(
  attemptId: number,
  input: { outcome: "confirmed_applied" | "confirmed_absent"; note: string },
  conn: Database.Database = db()
) {
  const note = input.note.trim();
  if (!note) throw new RewriteJobError("확인 메모가 필요합니다.", 400);
  return conn.transaction(() => {
    const attempt = getRewriteApplyAttempt(attemptId, conn);
    if (!attempt) throw new RewriteJobError("수정 시도를 찾을 수 없습니다.", 404);
    if (attempt.resolution_outcome) {
      if (attempt.resolution_outcome === input.outcome) return { alreadyResolved: true, attempt };
      throw new RewriteJobError("이미 반대 결과로 확인되었습니다.", 409);
    }
    if (attempt.state !== "uncertain") throw new RewriteJobError("확인 필요 상태가 아닙니다.", 409);
    const job = attempt.job_id ? getJob(attempt.job_id) : null;
    if (job && !["failed", "cancelled"].includes(job.status)) {
      throw new RewriteJobError("worker 작업이 종료된 뒤 결과를 확인하세요.", 409);
    }
    if (input.outcome === "confirmed_applied") {
      const appliedAt = new Date().toISOString();
      const dueAt = computeMeasureDueAt(appliedAt);
      conn.prepare(
        `UPDATE rewrite_apply_attempts SET state = 'applied', resolution_outcome = 'confirmed_applied',
           resolution_note = ?, resolved_at = datetime('now'), resolved_by = 'local-operator',
           applied_at = ?, measure_due_at = ?, updated_at = datetime('now') WHERE id = ?`
      ).run(note, appliedAt, dueAt, attemptId);
      finalizeTaskAndHistory(conn, { ...attempt, applied_at: appliedAt, measure_due_at: dueAt }, { manual: true, note });
    } else {
      conn.prepare(
        `UPDATE rewrite_apply_attempts SET state = 'confirmed_absent',
           resolution_outcome = 'confirmed_absent', resolution_note = ?,
           resolved_at = datetime('now'), resolved_by = 'local-operator',
           updated_at = datetime('now') WHERE id = ?`
      ).run(note, attemptId);
    }
    return { alreadyResolved: false, attempt: getRewriteApplyAttempt(attemptId, conn)! };
  }).immediate();
}

function finalizeTaskAndHistory(
  conn: Database.Database,
  attempt: RewriteApplyAttempt,
  result: unknown
) {
  if (attempt.task_id !== null) {
    conn.prepare(
      `UPDATE content_refresh_tasks SET status = 'done', applied_at = ?, apply_result = ?,
         latest_apply_attempt_id = ?, updated_at = datetime('now') WHERE id = ?`
    ).run(attempt.applied_at, JSON.stringify(result), attempt.id, attempt.task_id);
  }
  conn.prepare(
    `INSERT INTO content_refresh_history
       (page, baseline_ctr, baseline_impressions, baseline_position, completed_count,
        last_completed_at, measure_due_at, measured_at, measured_ctr, measured_impressions,
        measured_position, latest_apply_attempt_id, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?, NULL, NULL, NULL, NULL, ?, datetime('now'))
     ON CONFLICT(page) DO UPDATE SET
       baseline_ctr = excluded.baseline_ctr,
       baseline_impressions = excluded.baseline_impressions,
       baseline_position = excluded.baseline_position,
       completed_count = content_refresh_history.completed_count + 1,
       last_completed_at = excluded.last_completed_at,
       measure_due_at = excluded.measure_due_at,
       measured_at = NULL, measured_ctr = NULL, measured_impressions = NULL,
       measured_position = NULL, latest_apply_attempt_id = excluded.latest_apply_attempt_id,
       updated_at = datetime('now')`
  ).run(
    attempt.page, attempt.baseline_ctr, attempt.baseline_impressions,
    attempt.baseline_position, attempt.applied_at, attempt.measure_due_at, attempt.id
  );
}

function parseJson<T = unknown>(value: string | null): T | null {
  if (!value) return null;
  try { return JSON.parse(value) as T; } catch { return null; }
}
