import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { closeDb, dataDir, db, dbPath, migrateDatabase } from "./db";
import { readBackupSchedulerState, writeBackupSchedulerState } from "./runtime-status";
import { runtimeJoin, runtimeResolve } from "./runtime-path";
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

export function backupDir(): string {
  return process.env.TISTORY_BACKUP_DIR
    ? runtimeResolve(process.env.TISTORY_BACKUP_DIR)
    : runtimeJoin(dataDir(), "backups");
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
    // Quarantine the copy before it becomes visible to any worker. A snapshot cannot
    // establish whether its pending writes already happened after the backup.
    const restoredDb = new Database(candidate);
    try {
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

export function automaticBackupDue(now = new Date(), backups = listDbBackups(Number.MAX_SAFE_INTEGER)): boolean {
  const latest = backups.find((backup) => backup.kind === "automatic");
  if (!latest) return true;
  return Date.parse(latest.createdAt) < mostRecentBackupDue(now).getTime();
}

export async function runDueAutomaticBackup(now = new Date()): Promise<BackupInfo | null> {
  if (!automaticBackupDue(now)) return null;
  const previous = readBackupSchedulerState();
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
    const backup = await createDbBackup("automatic", now);
    const verification = await verifyDbBackup(backup.name);
    const retention = pruneAutomaticBackups();
    writeBackupSchedulerState({
      version: 1,
      lastAttemptAt: attemptAt,
      lastSuccessAt: verification.verifiedAt,
      lastVerifiedAt: verification.verifiedAt,
      lastBackupName: backup.name,
      lastError: null,
      retainedAutomatic: retention.retained.length,
      deletedAtLastRun: retention.deleted.length,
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
): () => void {
  const now = options.now ?? (() => new Date());
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let running = false;
  const schedule = () => {
    if (stopped || signal.aborted) return;
    const current = now();
    const delay = Math.max(1_000, nextBackupDue(current).getTime() - current.getTime());
    timer = setTimeout(run, delay);
    timer.unref();
  };
  const run = async () => {
    if (running || stopped || signal.aborted) return;
    running = true;
    try {
      await runDueAutomaticBackup(now());
    } catch (error) {
      options.onError?.(error);
    } finally {
      running = false;
      schedule();
    }
  };
  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  };
  signal.addEventListener("abort", stop, { once: true });
  void run();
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
