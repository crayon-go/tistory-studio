import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { closeDb, dataDir, db, dbPath, migrateDatabase } from "./db";
import { readBackupSchedulerState, writeBackupSchedulerState } from "./runtime-status";
import { runtimeJoin, runtimeResolve } from "./runtime-path";
import { assertTestBackupDir } from "./test-data-guard";
import type {
  BackupInfo,
  BackupKind,
  BackupOperationsStatus,
  BackupSchedulerState,
  BackupVerification,
} from "./ops-types";

const BACKUP_NAME = /^(auto|studio|pre-restore)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.db$/;
const KIND_PREFIX: Record<BackupKind, string> = {
  automatic: "auto",
  manual: "studio",
  "pre-restore": "pre-restore",
};

export class BackupRestoreConflictError extends Error {
  constructor() {
    super("현재 DB의 원격 발행·임시저장·수정 이력을 이 백업으로 보존할 수 없어 복구를 중단했습니다. 현재 DB를 유지하고 해당 이력이 포함된 백업을 선택하세요. 이력을 삭제하거나 초기화해 우회하지 마세요.");
    this.name = "BackupRestoreConflictError";
  }
}

export function backupDir(): string {
  const directory = process.env.TISTORY_BACKUP_DIR
    ? runtimeResolve(process.env.TISTORY_BACKUP_DIR)
    : runtimeJoin(dataDir(), "backups");
  assertTestBackupDir(directory, dataDir());
  return directory;
}

export async function createDbBackup(kind: BackupKind = "manual", now = new Date()): Promise<BackupInfo> {
  const directory = backupDir();
  fs.mkdirSync(directory, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const filePath = runtimeJoin(directory, `${KIND_PREFIX[kind]}-${stamp}.db`);
  await db().backup(filePath);
  return backupInfo(filePath);
}

export async function verifyDbBackup(name: string): Promise<BackupVerification> {
  const startedAt = Date.now();
  const source = backupPathForName(name);
  if (!fs.existsSync(source)) throw new Error("백업 파일을 찾을 수 없습니다.");
  const temporaryDir = fs.mkdtempSync(runtimeJoin(os.tmpdir(), "tistory-backup-verify-"));
  const candidate = runtimeJoin(temporaryDir, "candidate.db");
  try {
    fs.copyFileSync(source, candidate);
    validateCandidate(candidate);
    return {
      backup: backupInfo(source),
      verifiedAt: new Date().toISOString(),
      integrity: "ok",
      foreignKeys: "ok",
      durationMs: Date.now() - startedAt,
    };
  } finally {
    fs.rmSync(temporaryDir, { recursive: true, force: true });
  }
}

export async function restoreDbBackup(name: string): Promise<{ restored: BackupInfo; safetyBackup: BackupInfo }> {
  const source = backupPathForName(name);
  if (!fs.existsSync(source)) throw new Error("백업 파일을 찾을 수 없습니다.");
  await verifyDbBackup(name);

  const candidate = runtimeJoin(dataDir(), `.restore-${process.pid}-${Date.now()}.db`);
  try {
    fs.copyFileSync(source, candidate);
    validateCandidate(candidate);
    let snapshotEffects: Set<string>;
    const assertEffectsPreserved = () => {
      for (const effect of readRestoreEffects(db())) {
        if (!snapshotEffects.has(effect)) throw new BackupRestoreConflictError();
      }
    };
    // Quarantine the copy before it becomes visible to any worker. A snapshot cannot
    // establish whether its pending writes already happened after the backup.
    const restoredDb = new Database(candidate);
    try {
      // Compare before quarantine changes snapshot states. A safety copy alone
      // cannot prevent duplicate writes when newer effect records disappear.
      snapshotEffects = readRestoreEffects(restoredDb);
      assertEffectsPreserved();
      restoredDb.transaction(() => {
        restoredDb.exec(`
          UPDATE publish_job_items SET status = 'uncertain', resolution_outcome = NULL,
            error = 'Restored snapshot: reconcile remote state before retrying',
            cleared_at = NULL, updated_at = datetime('now')
          WHERE status IN ('pending', 'running', 'submitting');
          UPDATE rewrite_apply_attempts SET state = 'uncertain', resolution_outcome = NULL,
            last_error = 'Restored snapshot: reconcile remote state before retrying',
            updated_at = datetime('now')
          WHERE state IN ('prepared', 'submitting');
          UPDATE jobs SET status = 'failed',
            error = 'Restored snapshot: external writes quarantined; reconcile remote state',
            lease_owner = NULL, lease_token = NULL, lease_expires_at_ms = NULL,
            heartbeat_at_ms = NULL, finished_at_ms = unixepoch('now') * 1000,
            updated_at = datetime('now')
          WHERE status IN ('pending', 'running')
            AND (type IN ('publish.run', 'rewrite.apply') OR resource_key = 'tistory.write');
          DELETE FROM job_resource_leases WHERE job_id IN (
            SELECT id FROM jobs WHERE status = 'failed'
          );
        `);
      }).immediate();
    } finally {
      restoredDb.close();
    }
    const safetyBackup = await createDbBackup("pre-restore");
    // Backup creation yields to other requests. Recheck without another await
    // before replacing the DB; operators must still stop all other writers.
    assertEffectsPreserved();
    closeDb();
    removeIfExists(`${dbPath()}-wal`);
    removeIfExists(`${dbPath()}-shm`);
    fs.renameSync(candidate, dbPath());
    db();
    return { restored: backupInfo(source), safetyBackup };
  } finally {
    removeIfExists(candidate);
  }
}

function readRestoreEffects(conn: Database.Database): Set<string> {
  // Project durable effect identity/state, not mutable editor, progress, or
  // analytics fields. Include cleared/resolved and legacy records as evidence.
  const queries = [
    `SELECT p.id, p.draft_id, d.topic_id, p.tistory_url, p.scheduled_at,
            p.published_at, p.cancelled_at, COALESCE(p.created_at, p.published_at) AS created_at,
            p.scheduled_verified, p.schedule_verification_detail
       FROM posts p JOIN drafts d ON d.id = p.draft_id`,
    `SELECT id, job_id, position, draft_id, topic_id, mode, payload, status,
            post_id, tistory_url, scheduled_at, handoff_at, resolution_outcome,
            resolution_note, resolved_at, resolved_by, created_at
       FROM publish_job_items
      WHERE status IN ('submitting', 'uncertain', 'scheduled') OR post_id IS NOT NULL
         OR handoff_at IS NOT NULL OR resolution_outcome IS NOT NULL`,
    `SELECT id, topic_id, tistory_draft_sequence FROM drafts WHERE tistory_draft_sequence IS NOT NULL`,
    `SELECT id, created_at, has_post_history FROM topics WHERE has_post_history != 0`,
    `SELECT id, page, post_id, suggestion_revision, suggested_title,
            suggested_meta, suggested_intro, state, submission_token, submission_started_at,
            apply_result, applied_at, resolution_outcome, resolution_note, resolved_at,
            resolved_by, created_at
       FROM rewrite_apply_attempts
      WHERE state IN ('submitting', 'uncertain', 'applied', 'confirmed_absent')
         OR submission_token IS NOT NULL OR submission_started_at IS NOT NULL
         OR applied_at IS NOT NULL OR resolution_outcome IS NOT NULL`,
    `SELECT id, page, applied_at, apply_result, latest_apply_attempt_id
       FROM content_refresh_tasks WHERE applied_at IS NOT NULL`,
    `SELECT page, completed_count, last_completed_at, latest_apply_attempt_id
       FROM content_refresh_history WHERE completed_count > 0 OR last_completed_at IS NOT NULL`,
    `SELECT id, source_url, target_url, status, result, created_at FROM internal_backlinks`,
    `SELECT page, post_id, ads_inserted, cta_inserted, detail, applied_at FROM harvest_monetized`,
    `SELECT kind, entity_id, evidence FROM deleted_remote_effects`,
  ];
  return conn.transaction(() => new Set(queries.flatMap((sql, index) =>
    conn.prepare(sql).raw().all().map((row) => JSON.stringify([index, row]))
  )))();
}

export function deleteDbBackup(name: string): BackupInfo {
  const target = backupPathForName(name);
  if (!fs.existsSync(target)) throw new Error("백업 파일을 찾을 수 없습니다.");
  const info = backupInfo(target);
  fs.unlinkSync(target);
  return info;
}

export function listDbBackups(limit = 10): BackupInfo[] {
  const directory = backupDir();
  if (!fs.existsSync(directory)) return [];
  try {
    return fs
      .readdirSync(directory)
      .filter((name) => BACKUP_NAME.test(name))
      .map((name) => backupInfo(runtimeJoin(directory, name)))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  } catch {
    return [];
  }
}

export function pruneAutomaticBackups(): { retained: BackupInfo[]; deleted: BackupInfo[] } {
  const automatic = listDbBackups(Number.MAX_SAFE_INTEGER).filter((backup) => backup.kind === "automatic");
  const retainedNames = selectAutomaticRetention(automatic);
  const retained: BackupInfo[] = [];
  const deleted: BackupInfo[] = [];
  for (const backup of automatic) {
    if (retainedNames.has(backup.name)) {
      retained.push(backup);
    } else {
      fs.unlinkSync(backup.path);
      deleted.push(backup);
    }
  }
  return { retained, deleted };
}

export function selectAutomaticRetention(backups: BackupInfo[]): Set<string> {
  const sorted = [...backups].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const retained = new Set<string>();
  const daily = new Set<string>();
  const older: BackupInfo[] = [];
  for (const backup of sorted) {
    const day = localDay(new Date(backup.createdAt));
    if (daily.has(day)) continue;
    if (daily.size < 14) {
      daily.add(day);
      retained.add(backup.name);
    } else {
      older.push(backup);
    }
  }
  const weekly = new Set<string>();
  for (const backup of older) {
    const week = isoWeek(new Date(backup.createdAt));
    if (weekly.size >= 8) break;
    if (!weekly.has(week)) {
      weekly.add(week);
      retained.add(backup.name);
    }
  }
  return retained;
}

export async function automaticBackupDue(now = new Date(), backups = listDbBackups(Number.MAX_SAFE_INTEGER)): Promise<boolean> {
  const dueAt = mostRecentBackupDue(now).getTime();
  for (const backup of backups) {
    if (backup.kind !== "automatic" || !backup.size || Date.parse(backup.createdAt) < dueAt) continue;
    try {
      await verifyDbBackup(backup.name);
      return false;
    } catch {
      // A filename alone is not evidence of a usable daily backup.
    }
  }
  return true;
}

export async function runDueAutomaticBackup(now = new Date()): Promise<BackupInfo | null> {
  const previous = readBackupSchedulerState();
  if (!previous?.lastError && !(await automaticBackupDue(now))) return null;
  const attemptAt = now.toISOString();
  writeBackupSchedulerState({
    version: 1,
    lastAttemptAt: attemptAt,
    lastSuccessAt: previous?.lastSuccessAt ?? null,
    lastVerifiedAt: previous?.lastVerifiedAt ?? null,
    lastBackupName: previous?.lastBackupName ?? null,
    lastError: null,
    retainedAutomatic: previous?.retainedAutomatic ?? 0,
    deletedAtLastRun: 0,
  });
  try {
    const directory = backupDir();
    fs.mkdirSync(directory, { recursive: true });
    const backupTime = new Date(now);
    // Reserve a fresh name exclusively, including when restarting at the same timestamp.
    for (;;) {
      const name = `auto-${backupTime.toISOString().replace(/[:.]/g, "-")}.db`;
      try {
        fs.closeSync(fs.openSync(runtimeJoin(directory, name), "wx"));
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        backupTime.setTime(backupTime.getTime() + 1);
      }
    }
    const backup = await createDbBackup("automatic", backupTime);
    const verification = await verifyDbBackup(backup.name);
    const automatic = listDbBackups(Number.MAX_SAFE_INTEGER).filter((item) => item.kind === "automatic");
    const valid = [backup];
    for (const item of automatic) {
      if (item.name === backup.name || !item.size) continue;
      try {
        await verifyDbBackup(item.name);
        valid.push(item);
      } catch {
        // Preserve invalid evidence, even on later daily retention runs.
      }
    }
    const retainedNames = selectAutomaticRetention(valid);
    const deleted = valid.filter((item) => !retainedNames.has(item.name));
    for (const item of deleted) fs.unlinkSync(item.path);
    writeBackupSchedulerState({
      version: 1,
      lastAttemptAt: attemptAt,
      lastSuccessAt: verification.verifiedAt,
      lastVerifiedAt: verification.verifiedAt,
      lastBackupName: backup.name,
      lastError: null,
      retainedAutomatic: automatic.length - deleted.length,
      deletedAtLastRun: deleted.length,
    });
    return backup;
  } catch (error) {
    const state: BackupSchedulerState = {
      version: 1,
      lastAttemptAt: attemptAt,
      lastSuccessAt: previous?.lastSuccessAt ?? null,
      lastVerifiedAt: previous?.lastVerifiedAt ?? null,
      lastBackupName: previous?.lastBackupName ?? null,
      lastError: error instanceof Error ? error.message : String(error),
      retainedAutomatic: previous?.retainedAutomatic ?? 0,
      deletedAtLastRun: 0,
    };
    writeBackupSchedulerState(state);
    throw error;
  }
}

export function startBackupScheduler(
  signal: AbortSignal,
  options: { onError?: (error: unknown) => void; now?: () => Date } = {}
): () => Promise<void> {
  const now = options.now ?? (() => new Date());
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let running: Promise<void> | null = null;
  const schedule = () => {
    if (stopped || signal.aborted) return;
    const current = now();
    const delay = Math.max(1_000, nextBackupDue(current).getTime() - current.getTime());
    timer = setTimeout(run, delay);
    timer.unref();
  };
  const run = () => {
    if (running || stopped || signal.aborted) return;
    running = runDueAutomaticBackup(now()).then(() => {}, (error) => {
      options.onError?.(error);
    }).finally(() => {
      running = null;
      schedule();
    });
  };
  const stop = async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    await running;
  };
  const onAbort = () => { void stop().catch(() => {}); };
  signal.addEventListener("abort", onAbort, { once: true });
  run();
  return stop;
}

export function getBackupOperationsStatus(nowMs = Date.now()): BackupOperationsStatus {
  const backups = listDbBackups(Number.MAX_SAFE_INTEGER);
  const latestAutomatic = backups.find((backup) => backup.kind === "automatic") ?? null;
  const scheduler = readBackupSchedulerState();
  const ageHours = latestAutomatic ? Math.max(0, nowMs - Date.parse(latestAutomatic.createdAt)) / 3_600_000 : null;
  const failedLatestAttempt = Boolean(
    scheduler?.lastError &&
    scheduler.lastAttemptAt &&
    (!scheduler.lastSuccessAt || scheduler.lastAttemptAt > scheduler.lastSuccessAt)
  );
  const freshness = failedLatestAttempt
    ? "down"
    : ageHours === null
      ? "unknown"
      : ageHours > 36
        ? "warn"
        : "ok";
  return {
    directory: backupDir(),
    latestAutomatic,
    latestAny: backups[0] ?? null,
    automaticCount: backups.filter((backup) => backup.kind === "automatic").length,
    manualCount: backups.filter((backup) => backup.kind === "manual").length,
    preRestoreCount: backups.filter((backup) => backup.kind === "pre-restore").length,
    totalBytes: backups.reduce((sum, backup) => sum + backup.size, 0),
    freshness,
    ageHours,
    scheduler,
  };
}

export function nextBackupDue(now: Date): Date {
  const next = new Date(now);
  next.setHours(3, 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next;
}

function mostRecentBackupDue(now: Date): Date {
  const due = new Date(now);
  due.setHours(3, 0, 0, 0);
  if (due.getTime() > now.getTime()) due.setDate(due.getDate() - 1);
  return due;
}

function backupPathForName(name: string): string {
  if (!BACKUP_NAME.test(name)) throw new Error("잘못된 백업 파일명입니다.");
  const directory = backupDir();
  const resolved = runtimeResolve(directory, name);
  const root = runtimeResolve(directory) + path.sep;
  if (!resolved.startsWith(root)) throw new Error("잘못된 백업 경로입니다.");
  return resolved;
}

function validateCandidate(candidate: string): void {
  const candidateDb = new Database(candidate);
  try {
    candidateDb.pragma("foreign_keys = ON");
    const integrity = candidateDb.pragma("integrity_check") as { integrity_check: string }[];
    if (integrity.some((row) => row.integrity_check !== "ok")) {
      throw new Error("백업 DB 무결성 검사에 실패했습니다.");
    }
    migrateDatabase(candidateDb);
    const foreignKeyErrors = candidateDb.pragma("foreign_key_check") as unknown[];
    if (foreignKeyErrors.length > 0) throw new Error("백업 DB 외래키 검사에 실패했습니다.");
  } finally {
    candidateDb.close();
  }
}

function removeIfExists(filePath: string): void {
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
}

function backupInfo(filePath: string): BackupInfo {
  const stat = fs.statSync(filePath);
  const name = path.basename(filePath);
  const match = BACKUP_NAME.exec(name);
  if (!match) throw new Error("잘못된 백업 파일명입니다.");
  return {
    name,
    path: filePath,
    size: stat.size,
    createdAt: timestampFromName(match[2])?.toISOString() ?? stat.mtime.toISOString(),
    kind: match[1] === "auto" ? "automatic" : match[1] === "studio" ? "manual" : "pre-restore",
  };
}

function timestampFromName(stamp: string): Date | null {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(stamp);
  if (!match) return null;
  const date = new Date(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`);
  return Number.isFinite(date.getTime()) ? date : null;
}

function localDay(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function isoWeek(date: Date): string {
  const localDate = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = localDate.getUTCDay() || 7;
  localDate.setUTCDate(localDate.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(localDate.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((localDate.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${localDate.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}
