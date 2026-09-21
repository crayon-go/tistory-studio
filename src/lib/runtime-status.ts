import fs from "node:fs";
import { dataDir } from "./db";
import type { BackupSchedulerState, WorkerRuntimeStatus } from "./ops-types";
import { runtimeJoin } from "./runtime-path";

const WORKER_STATUS_FILE = "worker-status.json";
const BACKUP_STATUS_FILE = "backup-status.json";

interface WorkerStatusFile {
  version: 1;
  owner: string;
  pid: number;
  startedAt: string;
  heartbeatAt: string;
  stoppedAt: string | null;
}

export function runtimeDir(): string {
  return runtimeJoin(dataDir(), "runtime");
}

export function startWorkerHeartbeat(
  owner: string,
  options: { intervalMs?: number; now?: () => Date } = {}
): () => void {
  const now = options.now ?? (() => new Date());
  const startedAt = now().toISOString();
  let stopped = false;
  const write = (stoppedAt: string | null) => {
    const state: WorkerStatusFile = {
      version: 1,
      owner,
      pid: process.pid,
      startedAt,
      heartbeatAt: now().toISOString(),
      stoppedAt,
    };
    writeRuntimeJson(WORKER_STATUS_FILE, state);
  };
  write(null);
  const timer = setInterval(() => {
    if (!stopped) write(null);
  }, options.intervalMs ?? 15_000);
  timer.unref();
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    const stoppedAt = now().toISOString();
    write(stoppedAt);
  };
}

export function readWorkerRuntimeStatus(nowMs = Date.now()): WorkerRuntimeStatus {
  const state = readRuntimeJson<WorkerStatusFile>(WORKER_STATUS_FILE);
  if (!isWorkerStatusFile(state)) {
    return { status: "unknown", owner: null, pid: null, startedAt: null, heartbeatAt: null, stoppedAt: null, ageMs: null };
  }
  const heartbeatMs = Date.parse(state.heartbeatAt);
  if (!Number.isFinite(heartbeatMs)) {
    return { status: "unknown", owner: null, pid: null, startedAt: null, heartbeatAt: null, stoppedAt: null, ageMs: null };
  }
  const ageMs = Math.max(0, nowMs - heartbeatMs);
  const status = state.stoppedAt ? "stopped" : ageMs <= 45_000 ? "running" : "stale";
  return { ...state, status, ageMs };
}

export function writeBackupSchedulerState(state: BackupSchedulerState): void {
  writeRuntimeJson(BACKUP_STATUS_FILE, state);
}

export function readBackupSchedulerState(): BackupSchedulerState | null {
  const state = readRuntimeJson<BackupSchedulerState>(BACKUP_STATUS_FILE);
  if (!state || state.version !== 1) return null;
  return state;
}

function writeRuntimeJson(name: string, value: unknown): void {
  const dir = runtimeDir();
  fs.mkdirSync(dir, { recursive: true });
  const target = runtimeJoin(dir, name);
  const temporary = runtimeJoin(dir, `.${name}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temporary, target);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function readRuntimeJson<T>(name: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(runtimeJoin(runtimeDir(), name), "utf8")) as T;
  } catch {
    return null;
  }
}

function isWorkerStatusFile(value: WorkerStatusFile | null): value is WorkerStatusFile {
  return value?.version === 1 &&
    typeof value.owner === "string" &&
    typeof value.pid === "number" &&
    typeof value.startedAt === "string" &&
    typeof value.heartbeatAt === "string" &&
    (value.stoppedAt === null || typeof value.stoppedAt === "string");
}
