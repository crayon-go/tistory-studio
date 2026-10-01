import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { db } from "./db";

export type JobStatus = "pending" | "running" | "succeeded" | "failed" | "cancelled";

export interface JobProgress {
  current?: number;
  total?: number;
  percent?: number;
  message?: string;
  detail?: unknown;
}

export interface JobRecord {
  id: number;
  type: string;
  status: JobStatus;
  payload: string | null;
  result: string | null;
  error: string | null;
  queue_version: number;
  idempotency_key: string | null;
  available_at_ms: number | null;
  attempts: number;
  max_attempts: number;
  lease_owner: string | null;
  lease_token: string | null;
  lease_expires_at_ms: number | null;
  heartbeat_at_ms: number | null;
  progress: string | null;
  cancel_requested_at_ms: number | null;
  started_at_ms: number | null;
  finished_at_ms: number | null;
  retry_of_id: number | null;
  resource_key: string | null;
  created_at: string;
  updated_at: string;
}

export interface ClaimedJob extends JobRecord {
  lease_token: string;
}

export interface EnqueueOptions {
  idempotencyKey?: string;
  availableAtMs?: number;
  maxAttempts?: number;
  retryOfId?: number;
  resourceKey?: string;
}

export interface ClaimOptions {
  id?: number;
  types?: string[];
  excludeTypes?: string[];
  owner: string;
  leaseMs?: number;
  nowMs?: number;
}

export type CancellationResult = "cancelled" | "requested" | "terminal" | "not_found";
export type FailureResult = "pending" | "failed" | "cancelled" | "lost";

const DEFAULT_LEASE_MS = 60_000;
// Only these jobs have no feature-owned cancellation/retry state to repair.
export function supportsGenericJobControl(type: string): boolean {
  return ["publish.verify", "strategy.measure", "rewrite.measure"].includes(type);
}

const JOB_COLUMNS = `id, type, status, payload, result, error, queue_version,
  idempotency_key, available_at_ms, attempts, max_attempts, lease_owner,
  lease_token, lease_expires_at_ms, heartbeat_at_ms, progress,
  cancel_requested_at_ms, started_at_ms, finished_at_ms, retry_of_id, resource_key,
  created_at, updated_at`;

export function enqueueJob(
  type: string,
  payload: unknown = null,
  options: EnqueueOptions = {}
): { job: JobRecord; inserted: boolean } {
  if (!type.trim()) throw new Error("Job type is required");
  const maxAttempts = positiveInteger(options.maxAttempts ?? 1, "maxAttempts");
  const availableAtMs = options.availableAtMs ?? Date.now();
  const conn = db();
  const run = conn.transaction(() => {
    const result = conn
      .prepare(
        `INSERT INTO jobs (
           type, status, payload, queue_version, idempotency_key, available_at_ms,
           attempts, max_attempts, retry_of_id, resource_key
         ) VALUES (?, 'pending', ?, 1, ?, ?, 0, ?, ?, ?)
         ON CONFLICT DO NOTHING`
      )
      .run(
        type,
        serialize(payload),
        options.idempotencyKey ?? null,
        availableAtMs,
        maxAttempts,
        options.retryOfId ?? null,
        options.resourceKey ?? null
      );
    if (result.changes === 1) {
      return { job: getJobOrThrow(conn, Number(result.lastInsertRowid)), inserted: true };
    }
    if (!options.idempotencyKey) throw new Error("Unable to enqueue job");
    const existing = conn
      .prepare(
        `SELECT ${JOB_COLUMNS} FROM jobs
         WHERE queue_version = 1 AND type = ? AND idempotency_key = ?
           AND status IN ('pending', 'running')`
      )
      .get(type, options.idempotencyKey) as JobRecord | undefined;
    if (!existing) throw new Error("Unable to resolve idempotent job conflict");
    return { job: existing, inserted: false };
  });
  return run.immediate();
}

export function claimJob(options: ClaimOptions): ClaimedJob | null {
  if (!options.owner.trim()) throw new Error("Job lease owner is required");
  const nowMs = options.nowMs ?? Date.now();
  const leaseMs = positiveInteger(options.leaseMs ?? DEFAULT_LEASE_MS, "leaseMs");
  const types = options.types?.filter(Boolean) ?? [];
  if (options.types && types.length === 0) return null;
  const conn = db();
  const run = conn.transaction(() => {
    recoverStaleJobsInTransaction(conn, nowMs);
    const where = [
      "queue_version = 1",
      "status = 'pending'",
      "cancel_requested_at_ms IS NULL",
      "attempts < max_attempts",
      "available_at_ms <= ?",
      `(resource_key IS NULL OR NOT EXISTS (
         SELECT 1 FROM job_resource_leases r
         WHERE r.resource_key = jobs.resource_key AND r.lease_expires_at_ms > ?
       ))`,
    ];
    const params: (number | string)[] = [nowMs, nowMs];
    if (options.id !== undefined) {
      where.push("id = ?");
      params.push(options.id);
    }
    if (types.length > 0) {
      where.push(`type IN (${types.map(() => "?").join(", ")})`);
      params.push(...types);
    }
    const excluded = options.excludeTypes?.filter(Boolean) ?? [];
    if (excluded.length > 0) {
      where.push(`type NOT IN (${excluded.map(() => "?").join(", ")})`);
      params.push(...excluded);
    }
    const candidate = conn
      .prepare(`SELECT id FROM jobs WHERE ${where.join(" AND ")} ORDER BY available_at_ms, id LIMIT 1`)
      .get(...params) as { id: number } | undefined;
    if (!candidate) return null;

    const token = randomUUID();
    const result = conn
      .prepare(
        `UPDATE jobs SET
           status = 'running', attempts = attempts + 1, lease_owner = ?, lease_token = ?,
           lease_expires_at_ms = ?, heartbeat_at_ms = ?,
           started_at_ms = COALESCE(started_at_ms, ?), updated_at = datetime('now')
         WHERE id = ? AND queue_version = 1 AND status = 'pending'`
      )
      .run(options.owner, token, nowMs + leaseMs, nowMs, nowMs, candidate.id);
    if (result.changes !== 1) return null;
    const claimed = getJobOrThrow(conn, candidate.id) as ClaimedJob;
    if (claimed.resource_key && !acquireResourceLease(conn, claimed, options.owner, nowMs, leaseMs)) {
      conn.prepare(
        `UPDATE jobs SET status = 'pending', attempts = attempts - 1,
           lease_owner = NULL, lease_token = NULL, lease_expires_at_ms = NULL,
           heartbeat_at_ms = NULL, started_at_ms = CASE WHEN attempts = 1 THEN NULL ELSE started_at_ms END,
           updated_at = datetime('now') WHERE id = ? AND lease_token = ?`
      ).run(claimed.id, claimed.lease_token);
      return null;
    }
    return claimed;
  });
  return run.immediate();
}

export function heartbeatJob(
  id: number,
  leaseToken: string,
  options: { leaseMs?: number; nowMs?: number } = {}
): { ok: boolean; cancelRequested: boolean } {
  const nowMs = options.nowMs ?? Date.now();
  const leaseMs = positiveInteger(options.leaseMs ?? DEFAULT_LEASE_MS, "leaseMs");
  const conn = db();
  const result = conn
    .prepare(
      `UPDATE jobs SET heartbeat_at_ms = ?, lease_expires_at_ms = ?, updated_at = datetime('now')
       WHERE id = ? AND queue_version = 1 AND status = 'running' AND lease_token = ?`
    )
    .run(nowMs, nowMs + leaseMs, id, leaseToken);
  if (result.changes !== 1) return { ok: false, cancelRequested: false };
  if (!renewResourceLease(conn, id, leaseToken, nowMs, leaseMs)) {
    return { ok: false, cancelRequested: false };
  }
  const row = conn.prepare("SELECT cancel_requested_at_ms FROM jobs WHERE id = ?").get(id) as {
    cancel_requested_at_ms: number | null;
  };
  return { ok: true, cancelRequested: row.cancel_requested_at_ms !== null };
}

export function updateJobProgress(
  id: number,
  leaseToken: string,
  progress: JobProgress,
  options: { leaseMs?: number; nowMs?: number } = {}
): { ok: boolean; cancelRequested: boolean } {
  const nowMs = options.nowMs ?? Date.now();
  const leaseMs = positiveInteger(options.leaseMs ?? DEFAULT_LEASE_MS, "leaseMs");
  const conn = db();
  const result = conn
    .prepare(
      `UPDATE jobs SET progress = ?, heartbeat_at_ms = ?, lease_expires_at_ms = ?,
         updated_at = datetime('now')
       WHERE id = ? AND queue_version = 1 AND status = 'running' AND lease_token = ?`
    )
    .run(JSON.stringify(progress), nowMs, nowMs + leaseMs, id, leaseToken);
  if (result.changes !== 1) return { ok: false, cancelRequested: false };
  if (!renewResourceLease(conn, id, leaseToken, nowMs, leaseMs)) {
    return { ok: false, cancelRequested: false };
  }
  const row = conn.prepare("SELECT cancel_requested_at_ms FROM jobs WHERE id = ?").get(id) as {
    cancel_requested_at_ms: number | null;
  };
  return { ok: true, cancelRequested: row.cancel_requested_at_ms !== null };
}

export function completeJob(id: number, leaseToken: string, result: unknown = null): boolean {
  const nowMs = Date.now();
  const conn = db();
  const run = conn.transaction(() => {
  const updated = conn
    .prepare(
      `UPDATE jobs SET status = 'succeeded', result = ?, error = NULL, finished_at_ms = ?,
         lease_owner = NULL, lease_token = NULL, lease_expires_at_ms = NULL,
         updated_at = datetime('now')
       WHERE id = ? AND queue_version = 1 AND status = 'running' AND lease_token = ?
         AND cancel_requested_at_ms IS NULL`
    )
    .run(serialize(result), nowMs, id, leaseToken);
  if (updated.changes === 1) releaseResourceLease(conn, id, leaseToken);
  return updated.changes === 1;
  });
  return run.immediate();
}

export function failJob(
  id: number,
  leaseToken: string,
  error: string,
  options: { retryable?: boolean; retryAtMs?: number; nowMs?: number } = {}
): FailureResult {
  const nowMs = options.nowMs ?? Date.now();
  const conn = db();
  const run = conn.transaction(() => {
    const row = conn
      .prepare(
        `SELECT attempts, max_attempts, cancel_requested_at_ms FROM jobs
         WHERE id = ? AND queue_version = 1 AND status = 'running' AND lease_token = ?`
      )
      .get(id, leaseToken) as
      | { attempts: number; max_attempts: number; cancel_requested_at_ms: number | null }
      | undefined;
    if (!row) return "lost" as const;
    if (row.cancel_requested_at_ms !== null) {
      finishJob(conn, id, leaseToken, "cancelled", error, nowMs);
      return "cancelled" as const;
    }
    if (options.retryable && row.attempts < row.max_attempts) {
      conn
        .prepare(
          `UPDATE jobs SET status = 'pending', error = ?, available_at_ms = ?,
             lease_owner = NULL, lease_token = NULL, lease_expires_at_ms = NULL,
             heartbeat_at_ms = NULL, updated_at = datetime('now')
           WHERE id = ? AND status = 'running' AND lease_token = ?`
        )
        .run(error, options.retryAtMs ?? nowMs + retryDelayMs(row.attempts), id, leaseToken);
      releaseResourceLease(conn, id, leaseToken);
      return "pending" as const;
    }
    finishJob(conn, id, leaseToken, "failed", error, nowMs);
    return "failed" as const;
  });
  return run.immediate();
}

export function requestJobCancellation(
  id: number,
  reason = "Cancellation requested",
  nowMs = Date.now()
): CancellationResult {
  const conn = db();
  const run = conn.transaction(() => {
    const row = conn.prepare("SELECT status, queue_version FROM jobs WHERE id = ?").get(id) as
      | { status: JobStatus; queue_version: number }
      | undefined;
    if (!row) return "not_found" as const;
    if (row.queue_version !== 1) return "terminal" as const;
    if (row.status === "pending") {
      conn
        .prepare(
          `UPDATE jobs SET status = 'cancelled', cancel_requested_at_ms = ?, finished_at_ms = ?,
             error = COALESCE(error, ?), updated_at = datetime('now') WHERE id = ? AND status = 'pending'`
        )
        .run(nowMs, nowMs, reason, id);
      reconcileTerminatedRewrite(conn, id, reason);
      reconcileTerminatedDraft(conn, id);
      conn.prepare("DELETE FROM job_resource_leases WHERE job_id = ?").run(id);
      return "cancelled" as const;
    }
    if (row.status === "running") {
      conn
        .prepare(
          `UPDATE jobs SET cancel_requested_at_ms = COALESCE(cancel_requested_at_ms, ?),
             error = COALESCE(error, ?), updated_at = datetime('now')
           WHERE id = ? AND status = 'running'`
        )
        .run(nowMs, reason, id);
      return "requested" as const;
    }
    return "terminal" as const;
  });
  return run.immediate();
}

export function recoverStaleJobs(options: { nowMs?: number; ids?: number[] } = {}): {
  requeued: number;
  failed: number;
  cancelled: number;
} {
  const conn = db();
  const run = conn.transaction(() =>
    recoverStaleJobsInTransaction(conn, options.nowMs ?? Date.now(), options.ids)
  );
  return run.immediate();
}

export function retryJob(id: number, options: { nowMs?: number } = {}): JobRecord {
  const conn = db();
  const nowMs = options.nowMs ?? Date.now();
  const run = conn.transaction(() => {
    const source = conn
      .prepare(`SELECT ${JOB_COLUMNS} FROM jobs WHERE id = ?`)
      .get(id) as JobRecord | undefined;
    if (!source) throw new Error(`Job ${id} not found`);
    if (source.queue_version !== 1) throw new Error(`Job ${id} is read-only history`);
    if (!(["failed", "cancelled"] as JobStatus[]).includes(source.status)) {
      throw new Error(`Job ${id} is not retryable while ${source.status}`);
    }
    const retryKey = source.idempotency_key ?? `retry:${source.id}`;
    const inserted = conn
      .prepare(
        `INSERT INTO jobs (
           type, status, payload, queue_version, idempotency_key, available_at_ms,
           attempts, max_attempts, retry_of_id, resource_key
          ) VALUES (?, 'pending', ?, 1, ?, ?, 0, ?, ?, ?)
         ON CONFLICT DO NOTHING`
      )
      .run(source.type, source.payload, retryKey, nowMs, source.max_attempts, source.id, source.resource_key);
    if (inserted.changes === 1) return getJobOrThrow(conn, Number(inserted.lastInsertRowid));
    const active = conn
      .prepare(
        `SELECT ${JOB_COLUMNS} FROM jobs WHERE queue_version = 1 AND type = ?
         AND idempotency_key = ? AND status IN ('pending', 'running')`
      )
      .get(source.type, retryKey) as JobRecord | undefined;
    if (!active) throw new Error(`Unable to retry job ${id}`);
    return active;
  });
  return run.immediate();
}

export function getJob(id: number): JobRecord | null {
  return (db().prepare(`SELECT ${JOB_COLUMNS} FROM jobs WHERE id = ?`).get(id) as JobRecord | undefined) ?? null;
}

function recoverStaleJobsInTransaction(
  conn: Database.Database,
  nowMs: number,
  ids?: number[]
): { requeued: number; failed: number; cancelled: number } {
  if (ids && ids.length === 0) return { requeued: 0, failed: 0, cancelled: 0 };
  const idClause = ids ? ` AND id IN (${ids.map(() => "?").join(", ")})` : "";
  const rows = conn
    .prepare(
      `SELECT id, attempts, max_attempts, lease_token, cancel_requested_at_ms FROM jobs
       WHERE queue_version = 1 AND status = 'running' AND lease_expires_at_ms <= ?${idClause}`
    )
    .all(nowMs, ...(ids ?? [])) as {
    id: number;
    attempts: number;
    max_attempts: number;
    lease_token: string;
    cancel_requested_at_ms: number | null;
  }[];
  const counts = { requeued: 0, failed: 0, cancelled: 0 };
  for (const row of rows) {
    const error = "Worker lease expired";
    if (row.cancel_requested_at_ms !== null) {
      if (finishJob(conn, row.id, row.lease_token, "cancelled", error, nowMs)) counts.cancelled++;
    } else if (row.attempts >= row.max_attempts) {
      if (finishJob(conn, row.id, row.lease_token, "failed", error, nowMs)) counts.failed++;
    } else {
      const result = conn
        .prepare(
          `UPDATE jobs SET status = 'pending', error = ?, available_at_ms = ?,
             lease_owner = NULL, lease_token = NULL, lease_expires_at_ms = NULL,
             heartbeat_at_ms = NULL, updated_at = datetime('now')
           WHERE id = ? AND status = 'running' AND lease_token = ?`
        )
        .run(error, nowMs + retryDelayMs(row.attempts), row.id, row.lease_token);
      releaseResourceLease(conn, row.id, row.lease_token);
      counts.requeued += result.changes;
    }
  }
  return counts;
}

function finishJob(
  conn: Database.Database,
  id: number,
  leaseToken: string,
  status: "failed" | "cancelled",
  error: string,
  nowMs: number
): boolean {
  const result = conn
    .prepare(
      `UPDATE jobs SET status = ?, error = ?, finished_at_ms = ?, lease_owner = NULL,
         lease_token = NULL, lease_expires_at_ms = NULL, updated_at = datetime('now')
       WHERE id = ? AND status = 'running' AND lease_token = ?`
    )
    .run(status, error, nowMs, id, leaseToken);
  if (result.changes === 1) {
    reconcileTerminatedRewrite(conn, id, error);
    reconcileTerminatedDraft(conn, id);
    releaseResourceLease(conn, id, leaseToken);
  }
  return result.changes === 1;
}

function reconcileTerminatedRewrite(conn: Database.Database, jobId: number, error: string) {
  conn.prepare(
    `UPDATE rewrite_apply_attempts SET state = 'uncertain',
       last_error = COALESCE(last_error, ?), updated_at = datetime('now')
     WHERE job_id = ? AND state = 'submitting'`
  ).run(`Submission outcome is unknown: ${error}`, jobId);
}

function reconcileTerminatedDraft(conn: Database.Database, jobId: number) {
  const job = getJobOrThrow(conn, jobId);
  if (job.type !== "draft" || job.queue_version !== 1) return;
  let payload;
  try { payload = JSON.parse(job.payload ?? "null"); } catch { return; }
  if (!payload || !Number.isSafeInteger(payload.topicId) || payload.topicId <= 0 ||
      job.idempotency_key !== `draft:${payload.topicId}`) return;
  const expected = payload.expectedDraft;
  if (expected !== null) {
    if (!expected || !Number.isSafeInteger(expected.id) || expected.id <= 0 ||
        !Number.isSafeInteger(expected.revision) || expected.revision < 0) return;
    const draft = conn.prepare("SELECT topic_id, revision FROM drafts WHERE id = ?").get(expected.id) as
      | { topic_id: number; revision: number } | undefined;
    if (draft && (draft.topic_id !== payload.topicId || draft.revision < expected.revision)) return;
  }
  // A newer generation owns the topic, even if it has already finished. Other
  // active jobs for the same topic also win over this interrupted generation.
  const successor = conn.prepare(
    `SELECT 1 FROM jobs WHERE queue_version = 1 AND type = 'draft' AND id != ?
       AND (idempotency_key = ? OR
         CASE WHEN json_valid(payload) THEN json_extract(payload, '$.topicId') END = ?)
       AND (id > ? OR status IN ('pending', 'running')) LIMIT 1`
  ).get(jobId, job.idempotency_key, payload.topicId, jobId);
  if (successor) return;
  // Progress can lag the draft commit (or refer to a deleted draft). Never use
  // it to infer success or rewrite content/revisions; only restore an idle state.
  conn.prepare(
    `UPDATE topics SET status = CASE
       WHEN EXISTS (SELECT 1 FROM drafts WHERE topic_id = topics.id) THEN 'review' ELSE 'queued' END
     WHERE id = ? AND status IN ('drafting', 'thumbnailing')`
  ).run(payload.topicId);
}

function acquireResourceLease(
  conn: Database.Database,
  job: ClaimedJob,
  owner: string,
  nowMs: number,
  leaseMs: number
): boolean {
  if (!job.resource_key) return true;
  const result = conn.prepare(
    `INSERT INTO job_resource_leases
       (resource_key, job_id, lease_owner, lease_token, lease_expires_at_ms, heartbeat_at_ms, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(resource_key) DO UPDATE SET
       job_id = excluded.job_id, lease_owner = excluded.lease_owner,
       lease_token = excluded.lease_token, lease_expires_at_ms = excluded.lease_expires_at_ms,
       heartbeat_at_ms = excluded.heartbeat_at_ms, updated_at = datetime('now')
     WHERE job_resource_leases.lease_expires_at_ms <= ?`
  ).run(job.resource_key, job.id, owner, job.lease_token, nowMs + leaseMs, nowMs, nowMs);
  return result.changes === 1;
}

function renewResourceLease(
  conn: Database.Database,
  jobId: number,
  leaseToken: string,
  nowMs: number,
  leaseMs: number
): boolean {
  const job = conn.prepare("SELECT resource_key FROM jobs WHERE id = ?").get(jobId) as
    | { resource_key: string | null }
    | undefined;
  if (!job?.resource_key) return true;
  return conn.prepare(
    `UPDATE job_resource_leases SET heartbeat_at_ms = ?, lease_expires_at_ms = ?,
       updated_at = datetime('now')
     WHERE resource_key = ? AND job_id = ? AND lease_token = ?`
  ).run(nowMs, nowMs + leaseMs, job.resource_key, jobId, leaseToken).changes === 1;
}

function releaseResourceLease(conn: Database.Database, jobId: number, leaseToken: string) {
  conn.prepare("DELETE FROM job_resource_leases WHERE job_id = ? AND lease_token = ?")
    .run(jobId, leaseToken);
}

function retryDelayMs(attempts: number): number {
  return Math.min(300_000, 5_000 * 2 ** Math.max(0, attempts - 1));
}

function getJobOrThrow(conn: Database.Database, id: number): JobRecord {
  const row = conn.prepare(`SELECT ${JOB_COLUMNS} FROM jobs WHERE id = ?`).get(id) as
    | JobRecord
    | undefined;
  if (!row) throw new Error(`Job ${id} not found`);
  return row;
}

function serialize(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error("Job value is not JSON serializable");
  return serialized;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}
