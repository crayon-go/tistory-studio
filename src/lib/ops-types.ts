export interface FailureRow {
  id: number;
  draft_id: number;
  topic_id: number;
  scheduled_at: string | null;
  failure_type: string;
  diagnostics_dir: string | null;
  error: string;
  failed_at: string;
  title: string | null;
}

export interface JobRow {
  id: number;
  type: string;
  status: string;
  payload: string | null;
  result: string | null;
  error: string | null;
  queue_version: number;
  idempotency_key: string | null;
  available_at_ms: number | null;
  attempts: number;
  max_attempts: number;
  lease_owner: string | null;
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
  stale?: 0 | 1;
}

export interface JobsResponse {
  jobs: JobRow[];
  types: string[];
  statuses: string[];
}

export interface FailuresResponse {
  failures: FailureRow[];
  types: { type: string; count: number }[];
}

export interface HealthService {
  id: string;
  label: string;
  status: "ok" | "warn" | "down" | "off";
  detail: string;
  latencyMs?: number;
}

export interface HealthResponse {
  fetchedAt: string;
  services: HealthService[];
}

export type BackupKind = "automatic" | "manual" | "pre-restore";

export interface BackupInfo {
  name: string;
  path: string;
  size: number;
  createdAt: string;
  kind: BackupKind;
}

export interface BackupVerification {
  backup: BackupInfo;
  verifiedAt: string;
  integrity: "ok";
  foreignKeys: "ok";
  durationMs: number;
}

export interface WorkerRuntimeStatus {
  status: "running" | "stale" | "stopped" | "unknown";
  owner: string | null;
  pid: number | null;
  startedAt: string | null;
  heartbeatAt: string | null;
  stoppedAt: string | null;
  ageMs: number | null;
}

export interface BackupSchedulerState {
  version: 1;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastVerifiedAt: string | null;
  lastBackupName: string | null;
  lastError: string | null;
  retainedAutomatic: number;
  deletedAtLastRun: number;
}

export interface BackupOperationsStatus {
  directory: string;
  latestAutomatic: BackupInfo | null;
  latestAny: BackupInfo | null;
  automaticCount: number;
  manualCount: number;
  preRestoreCount: number;
  totalBytes: number;
  freshness: "ok" | "warn" | "down" | "unknown";
  ageHours: number | null;
  scheduler: BackupSchedulerState | null;
}

export interface StorageVolumeStatus {
  path: string;
  status: "ok" | "warn" | "down";
  totalBytes: number | null;
  freeBytes: number | null;
  usedBytes: number | null;
  freePercent: number | null;
  device: number | null;
  error: string | null;
}

export interface StorageOperationsStatus {
  data: StorageVolumeStatus;
  backup: StorageVolumeStatus;
  sameFilesystem: boolean;
  breakdown: {
    databaseBytes: number;
    thumbnailsBytes: number;
    failuresBytes: number;
    backupsBytes: number;
  };
}

export interface OperationsStatus {
  worker: WorkerRuntimeStatus;
  // 워커가 현재 디스크의 코드로 돌고 있는지. stale이면 재시작 전까지 발행이 막힌다.
  workerFreshness: WorkerFreshnessStatus;
  backup: BackupOperationsStatus;
  storage: StorageOperationsStatus;
}

export interface WorkerFreshnessStatus {
  state: "fresh" | "stale" | "not_running" | "unknown";
  detail: string;
  workerStartedAt: string | null;
  workerPid: number | null;
  newestFile: string | null;
  newestFileAt: string | null;
}
