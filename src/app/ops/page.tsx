"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Archive, ArrowLeft, RefreshCw, Trash2 } from "lucide-react";
import { FailuresTable, JobsTable } from "@/components/OpsTables";
import AdSenseSettings from "@/components/AdSenseSettings";
import type {
  BackupInfo,
  BackupVerification,
  FailureRow,
  FailuresResponse,
  HealthResponse,
  HealthService,
  JobRow,
  OperationsStatus,
} from "@/lib/ops-types";
import { cancelOpsJob, listOpsJobs, retryOpsJob } from "@/lib/client-api";
import { promptPublishResolution } from "@/components/PublishBar";
import type { PublishBatchView } from "@/lib/publish-batch";

interface OpsSummary {
  fetchedAt: string;
  usage: UsageRow[];
  usageByDay: UsageDayRow[];
  usageByModel: UsageModelRow[];
  failures: FailureRow[];
  jobs: { status: string; count: number }[];
  staleJobs: number;
  recentJobs: JobRow[];
  unresolvedPublishItems: UnresolvedPublishItem[];
  backups: BackupRow[];
  pendingPublishChecks: PendingPublishCheck[];
  upcomingScheduled: ScheduledPostRow[];
  refreshTasks: RefreshTaskRow[];
  operations: OperationsStatus;
}

interface UsageRow {
  feature: string;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_create_tokens: number;
}

interface UsageDayRow extends Omit<UsageRow, "feature"> {
  day: string;
}

interface UsageModelRow extends Omit<UsageRow, "feature"> {
  model: string;
}

type BackupRow = BackupInfo;

interface PendingPublishCheck {
  topic_id: number;
  draft_id: number;
  title: string | null;
  tistory_url: string | null;
  scheduled_at: string;
}

type ScheduledPostRow = PendingPublishCheck;

interface UnresolvedPublishItem {
  id: number;
  job_id: number;
  draft_id: number;
  topic_id: number;
  title: string;
  scheduled_at: string;
  error: string | null;
  diagnostics_dir: string | null;
  tistory_url: string | null;
  schedule_verification_detail: string | null;
  job_status: string;
}

interface RefreshTaskRow {
  id: number;
  page: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
  reasons: string[];
  status: string;
  created_at: string;
  updated_at: string;
  draft_id: number | null;
  draft_title: string | null;
  topic_id: number | null;
}

interface RefreshTasksResponse {
  tasks: RefreshTaskRow[];
  counts: { status: string; count: number }[];
}

export default function OpsPage() {
  const [data, setData] = useState<OpsSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cleanupMessage, setCleanupMessage] = useState<string | null>(null);
  const [cleaning, setCleaning] = useState(false);
  const [backupMessage, setBackupMessage] = useState<string | null>(null);
  const [backingUp, setBackingUp] = useState(false);
  const [verifyingBackup, setVerifyingBackup] = useState<string | null>(null);
  const [restoringBackup, setRestoringBackup] = useState<string | null>(null);
  const [deletingBackup, setDeletingBackup] = useState<string | null>(null);
  const [unschedulingDraftId, setUnschedulingDraftId] = useState<number | null>(null);
  const [resolvingPublishItemId, setResolvingPublishItemId] = useState<number | null>(null);
  const [verifyMessage, setVerifyMessage] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [jobRows, setJobRows] = useState<JobRow[]>([]);
  const [jobTypes, setJobTypes] = useState<string[]>([]);
  const [jobStatuses, setJobStatuses] = useState<string[]>([]);
  const [jobStatusFilter, setJobStatusFilter] = useState("");
  const [jobTypeFilter, setJobTypeFilter] = useState("");
  const [jobLoading, setJobLoading] = useState(true);
  const [retryMessage, setRetryMessage] = useState<string | null>(null);
  const [retryingJobId, setRetryingJobId] = useState<number | null>(null);
  const [cancellingJobId, setCancellingJobId] = useState<number | null>(null);
  const [cancellingStaleJobs, setCancellingStaleJobs] = useState(false);
  const [refreshTaskMessage, setRefreshTaskMessage] = useState<string | null>(null);
  const [updatingRefreshTaskId, setUpdatingRefreshTaskId] = useState<number | null>(null);
  const [refreshTaskStatusFilter, setRefreshTaskStatusFilter] = useState("");
  const [refreshTaskRows, setRefreshTaskRows] = useState<RefreshTaskRow[]>([]);
  const [refreshTaskCounts, setRefreshTaskCounts] = useState<{ status: string; count: number }[]>([]);
  const [refreshTasksLoading, setRefreshTasksLoading] = useState(true);
  const [failureRows, setFailureRows] = useState<FailureRow[]>([]);
  const [failureTypes, setFailureTypes] = useState<{ type: string; count: number }[]>([]);
  const [failureTypeFilter, setFailureTypeFilter] = useState("");
  const [failuresLoading, setFailuresLoading] = useState(true);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthLoading, setHealthLoading] = useState(true);

  async function loadSummary() {
    setError(null);
    const res = await fetch("/api/ops/summary");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    setData((await res.json()) as OpsSummary);
  }

  async function loadJobs(status = jobStatusFilter, type = jobTypeFilter) {
    const result = await listOpsJobs({ status, type, limit: 100 });
    setJobRows(result.jobs);
    setJobTypes(result.types);
    setJobStatuses(result.statuses);
  }

  async function loadFailures(type = failureTypeFilter) {
    const params = new URLSearchParams({ limit: "50" });
    if (type) params.set("type", type);
    const res = await fetch(`/api/ops/publish-failures?${params.toString()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const result = (await res.json()) as FailuresResponse;
    setFailureRows(result.failures);
    setFailureTypes(result.types);
  }

  async function loadRefreshTasks(status = refreshTaskStatusFilter) {
    const params = new URLSearchParams({ limit: "100" });
    if (status) params.set("status", status);
    const res = await fetch(`/api/gsc/refresh-tasks?${params.toString()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const result = (await res.json()) as RefreshTasksResponse;
    setRefreshTaskRows(result.tasks);
    setRefreshTaskCounts(result.counts);
  }

  async function loadHealth(refresh = false) {
    setHealthLoading(true);
    try {
      const res = await fetch(`/api/health${refresh ? "?refresh=1" : ""}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setHealth((await res.json()) as HealthResponse);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setHealthLoading(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    fetch("/api/ops/summary")
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<OpsSummary>;
      })
      .then((summary) => {
        if (!cancelled) setData(summary);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/health")
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<HealthResponse>;
      })
      .then((result) => {
        if (!cancelled) setHealth(result);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setHealthLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    listOpsJobs({
      status: jobStatusFilter,
      type: jobTypeFilter,
      limit: 100,
      signal: controller.signal,
    })
      .then((result) => {
        setJobRows(result.jobs);
        setJobTypes(result.types);
        setJobStatuses(result.statuses);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setJobLoading(false);
      });
    return () => controller.abort();
  }, [jobStatusFilter, jobTypeFilter]);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams({ limit: "50" });
    if (failureTypeFilter) params.set("type", failureTypeFilter);
    fetch(`/api/ops/publish-failures?${params.toString()}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<FailuresResponse>;
      })
      .then((result) => {
        if (cancelled) return;
        setFailureRows(result.failures);
        setFailureTypes(result.types);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setFailuresLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [failureTypeFilter]);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams({ limit: "100" });
    if (refreshTaskStatusFilter) params.set("status", refreshTaskStatusFilter);
    fetch(`/api/gsc/refresh-tasks?${params.toString()}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<RefreshTasksResponse>;
      })
      .then((result) => {
        if (cancelled) return;
        setRefreshTaskRows(result.tasks);
        setRefreshTaskCounts(result.counts);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setRefreshTasksLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [refreshTaskStatusFilter]);

  function changeFailureTypeFilter(value: string) {
    setFailuresLoading(true);
    setFailureTypeFilter(value);
  }

  function changeRefreshTaskStatusFilter(value: string) {
    setRefreshTasksLoading(true);
    setRefreshTaskStatusFilter(value);
  }

  function changeJobStatusFilter(value: string) {
    setJobLoading(true);
    setJobStatusFilter(value);
  }

  function changeJobTypeFilter(value: string) {
    setJobLoading(true);
    setJobTypeFilter(value);
  }

  async function cleanupLogs() {
    if (cleaning) return;
    const ok = window.confirm(
      "성공/취소 작업 이력 30일 초과분과 사용량 로그 180일 초과분만 정리합니다. 실패 기록은 보존됩니다. 진행할까요?"
    );
    if (!ok) return;
    setCleaning(true);
    setCleanupMessage(null);
    try {
      const res = await fetch("/api/ops/cleanup", { method: "POST" });
      const result = (await res.json()) as { deletedJobs?: number; deletedUsageEvents?: number; error?: string };
      if (!res.ok) throw new Error(result.error ?? `HTTP ${res.status}`);
      setCleanupMessage(
        `작업 이력 ${result.deletedJobs ?? 0}개, 사용량 로그 ${result.deletedUsageEvents ?? 0}개를 정리했습니다.`
      );
      await loadSummary();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCleaning(false);
    }
  }

  async function createBackup() {
    if (backingUp) return;
    setBackingUp(true);
    setBackupMessage(null);
    try {
      const res = await fetch("/api/ops/backups", { method: "POST" });
      const result = (await res.json()) as { backup?: BackupRow; error?: string; message?: string };
      if (!res.ok || !result.backup) throw new Error(result.message ?? result.error ?? `HTTP ${res.status}`);
      setBackupMessage(`백업을 생성했습니다: ${result.backup.name}`);
      await loadSummary();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBackingUp(false);
    }
  }

  async function restoreBackup(row: BackupRow) {
    if (restoringBackup) return;
    const ok = window.confirm(
      `현재 DB를 '${row.name}' 백업으로 복구합니다. 복구 직전 안전 백업을 자동 생성하지만, 현재 화면 데이터가 이전 시점으로 되돌아갑니다. 진행할까요?`
    );
    if (!ok) return;
    setRestoringBackup(row.name);
    setBackupMessage(null);
    try {
      const res = await fetch("/api/ops/backups/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: row.name }),
      });
      const result = (await res.json()) as {
        restored?: BackupRow;
        safetyBackup?: BackupRow;
        error?: string;
        message?: string;
      };
      if (!res.ok || !result.restored) throw new Error(result.message ?? result.error ?? `HTTP ${res.status}`);
      setBackupMessage(
        `DB를 ${result.restored.name} 시점으로 복구했습니다. 안전 백업: ${result.safetyBackup?.name ?? "생성됨"}`
      );
      await loadSummary();
      await loadJobs();
      await loadFailures();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRestoringBackup(null);
    }
  }

  async function verifyBackup(row: BackupRow) {
    if (verifyingBackup) return;
    setVerifyingBackup(row.name);
    setBackupMessage(null);
    try {
      const res = await fetch("/api/ops/backups/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: row.name }),
      });
      const result = (await res.json()) as { verification?: BackupVerification; error?: string; message?: string };
      if (!res.ok || !result.verification) throw new Error(result.message ?? result.error ?? `HTTP ${res.status}`);
      setBackupMessage(
        `${result.verification.backup.name} 검증 완료 (${result.verification.durationMs}ms, 무결성/외래키 정상)`
      );
      await loadSummary();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setVerifyingBackup(null);
    }
  }

  async function deleteBackup(row: BackupRow) {
    if (deletingBackup) return;
    const ok = window.confirm(`'${row.name}' 백업 파일을 삭제할까요? 이 작업은 되돌릴 수 없습니다.`);
    if (!ok) return;
    setDeletingBackup(row.name);
    setBackupMessage(null);
    try {
      const res = await fetch("/api/ops/backups", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: row.name }),
      });
      const result = (await res.json()) as { deleted?: BackupRow; error?: string; message?: string };
      if (!res.ok || !result.deleted) throw new Error(result.message ?? result.error ?? `HTTP ${res.status}`);
      setBackupMessage(`백업을 삭제했습니다: ${result.deleted.name}`);
      await loadSummary();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingBackup(null);
    }
  }

  async function unschedulePost(row: ScheduledPostRow) {
    if (unschedulingDraftId !== null) return;
    const ok = window.confirm(
      `'${row.title ?? `Draft #${row.draft_id}`}' 예약글을 티스토리 관리자에서 이미 삭제했나요?\n\n삭제를 확인한 경우에만 앱 상태를 발행대기로 되돌릴 수 있습니다.`
    );
    if (!ok) return;
    const note = window.prompt("티스토리 예약글 삭제 확인 메모를 입력하세요.");
    if (!note?.trim()) return;
    setUnschedulingDraftId(row.draft_id);
    setVerifyMessage(null);
    try {
      const res = await fetch(`/api/publish/unschedule/${row.draft_id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ remoteDeletionConfirmed: true, note: note.trim() }),
      });
      const result = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(result.error ?? `HTTP ${res.status}`);
      setVerifyMessage(`원격 삭제 확인을 기록하고 발행대기로 되돌렸습니다: ${row.title ?? `Draft #${row.draft_id}`}.`);
      await loadSummary();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUnschedulingDraftId(null);
    }
  }

  async function resolveUncertainPublish(
    row: UnresolvedPublishItem,
    outcome: "confirmed_scheduled" | "confirmed_absent"
  ) {
    if (resolvingPublishItemId !== null) return;
    setResolvingPublishItemId(row.id);
    setVerifyMessage(null);
    setError(null);
    try {
      // Summary omits mode/fence metadata. Read the existing batch endpoint rather
      // than infer draft saving from a missing URL or change the summary contract.
      const batchResponse = await fetch(`/api/publish/batches/${row.job_id}`, { cache: "no-store" });
      if (!batchResponse.ok) throw new Error(`HTTP ${batchResponse.status}`);
      const { batch } = await batchResponse.json() as { batch: PublishBatchView | null };
      const item = batch?.items.find((entry) => entry.id === row.id);
      if (!batch || !item || !["succeeded", "failed", "cancelled"].includes(batch.status)) {
        throw new Error("종료된 배치의 발행 항목을 확인하지 못했습니다. 새로고침 후 다시 확인하세요.");
      }
      const actualOutcome = outcome === "confirmed_scheduled" && item.mode === "draft" && item.handoffAt === null
        ? "confirmed_draft" : outcome;
      const input = promptPublishResolution(item, actualOutcome);
      if (!input) return;
      const res = await fetch(`/api/publish/items/${row.id}/resolution`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      const result = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(result.error ?? `HTTP ${res.status}`);
      setVerifyMessage(
        actualOutcome === "confirmed_draft"
          ? `임시저장을 확인했습니다. Studio의 사람이 발행할 대기열에서 이어서 처리하세요: ${row.title}`
          : actualOutcome === "confirmed_scheduled"
          ? `예약 등록을 수동 확인했습니다: ${row.title}`
          : `임시저장함과 글 목록 모두 없음을 확인하고 발행대기로 되돌렸습니다: ${row.title}`
      );
      await loadSummary();
      await loadJobs();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setResolvingPublishItemId(null);
    }
  }

  async function verifyPublished() {
    if (verifying) return;
    setVerifying(true);
    setVerifyMessage(null);
    try {
      const res = await fetch("/api/ops/verify-published", { method: "POST" });
      const result = (await res.json()) as {
        queued?: boolean;
        jobId?: number;
        checked?: number;
        verified?: number;
        remaining?: number;
        error?: string;
      };
      if (!res.ok) throw new Error(result.error ?? `HTTP ${res.status}`);
      if (result.jobId) {
        setVerifyMessage(
          result.queued
            ? `발행 확인 작업 #${result.jobId}을 대기열에 추가했습니다.`
            : `발행 확인 작업 #${result.jobId}이 이미 대기/실행 중입니다.`
        );
        await loadSummary();
        await loadJobs();
        return;
      }
      setVerifyMessage(
        `검증 ${result.checked ?? 0}개 중 ${result.verified ?? 0}개를 발행 완료로 전환했습니다. 남은 대기 ${result.remaining ?? 0}개.`
      );
      await loadSummary();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setVerifying(false);
    }
  }

  async function retryJob(row: JobRow) {
    if (retryingJobId !== null) return;
    setRetryingJobId(row.id);
    setRetryMessage(null);
    try {
      const result = await retryOpsJob(row.id);
      setRetryMessage(`#${row.id} ${row.type} 작업을 #${result.jobId}로 재대기했습니다.`);
      await loadSummary();
      await loadJobs();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRetryingJobId(null);
    }
  }

  async function cancelJob(row: JobRow) {
    if (cancellingJobId !== null) return;
    const ok = window.confirm(`#${row.id} ${row.type} 작업에 취소를 요청할까요? 실행 중이면 다음 heartbeat에서 중단됩니다.`);
    if (!ok) return;
    setCancellingJobId(row.id);
    setRetryMessage(null);
    try {
      await cancelOpsJob(row.id);
      setRetryMessage(
        row.status === "running"
          ? `#${row.id} ${row.type} 작업에 취소를 요청했습니다.`
          : `#${row.id} ${row.type} 작업을 취소 처리했습니다.`
      );
      await loadSummary();
      await loadJobs();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCancellingJobId(null);
    }
  }

  async function cancelStaleJobs() {
    if (cancellingStaleJobs) return;
    const ok = window.confirm("만료된 durable 작업 lease를 복구할까요?");
    if (!ok) return;
    setCancellingStaleJobs(true);
    setRetryMessage(null);
    try {
      const res = await fetch("/api/ops/jobs/cancel-stale", { method: "POST" });
      const result = (await res.json().catch(() => ({}))) as {
        requeued?: number;
        failed?: number;
        durableCancelled?: number;
        error?: string;
      };
      if (!res.ok) throw new Error(result.error ?? `HTTP ${res.status}`);
      setRetryMessage(
        `durable 재대기 ${result.requeued ?? 0}개 · 실패 ${result.failed ?? 0}개 · 취소 완료 ${result.durableCancelled ?? 0}개`
      );
      await loadSummary();
      await loadJobs();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCancellingStaleJobs(false);
    }
  }

  async function updateRefreshTaskStatus(id: number, status: string) {
    if (updatingRefreshTaskId !== null) return;
    setUpdatingRefreshTaskId(id);
    setRefreshTaskMessage(null);
    try {
      const res = await fetch("/api/gsc/refresh-tasks", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, status }),
      });
      const result = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(result.error ?? `HTTP ${res.status}`);
      setRefreshTaskMessage(`업데이트 큐 #${id} 상태를 ${refreshTaskStatusLabel(status)}로 변경했습니다.`);
      await loadSummary();
      await loadRefreshTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUpdatingRefreshTaskId(null);
    }
  }

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950">
      <header className="border-b bg-white/90 backdrop-blur dark:border-zinc-800 dark:bg-zinc-900/90">
        <div className="mx-auto flex max-w-7xl flex-col gap-4 px-5 py-5 sm:px-6 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex items-center gap-3">
            <Link href="/" className="inline-flex min-h-10 items-center gap-1 rounded-lg px-3 py-2 text-sm font-medium text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800">
              <ArrowLeft className="h-4 w-4" /> Studio
            </Link>
            <div>
              <h1 className="text-2xl font-black tracking-tight text-zinc-950 dark:text-zinc-50">Ops</h1>
              <p className="text-sm text-zinc-500">세션, 실패, 예약, 작업 큐 운영 상태</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={createBackup}
              disabled={backingUp}
              className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-zinc-300 px-3.5 py-2 text-sm font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
            >
              <Archive className="h-3.5 w-3.5" /> {backingUp ? "백업 중" : "DB 백업"}
            </button>
            <button
              onClick={cleanupLogs}
              disabled={cleaning}
              className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-zinc-300 px-3.5 py-2 text-sm font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
            >
              <Trash2 className="h-3.5 w-3.5" /> {cleaning ? "정리 중" : "로그 정리"}
            </button>
            {data && <span className="rounded-full bg-zinc-100 px-3 py-1.5 text-sm text-zinc-500 dark:bg-zinc-800">{new Date(data.fetchedAt).toLocaleString()}</span>}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-6 px-5 py-6 sm:px-6">
        <AdSenseSettings />
        {error && (
          <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
            {error}
          </div>
        )}
        {cleanupMessage && (
          <div className="rounded-md border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-200">
            {cleanupMessage}
          </div>
        )}
        {backupMessage && (
          <div className="rounded-md border border-blue-200 bg-blue-50 p-3 text-sm text-blue-800 dark:border-blue-900 dark:bg-blue-950 dark:text-blue-200">
            {backupMessage}
          </div>
        )}
        {verifyMessage && (
          <div className="rounded-md border border-sky-200 bg-sky-50 p-3 text-sm text-sky-800 dark:border-sky-900 dark:bg-sky-950 dark:text-sky-200">
            {verifyMessage}
          </div>
        )}
        {retryMessage && (
          <div className="rounded-md border border-purple-200 bg-purple-50 p-3 text-sm text-purple-800 dark:border-purple-900 dark:bg-purple-950 dark:text-purple-200">
            {retryMessage}
          </div>
        )}
        {refreshTaskMessage && (
          <div className="rounded-md border border-cyan-200 bg-cyan-50 p-3 text-sm text-cyan-800 dark:border-cyan-900 dark:bg-cyan-950 dark:text-cyan-200">
            {refreshTaskMessage}
          </div>
        )}
        {!data && !error && <div className="text-sm text-zinc-500">불러오는 중...</div>}
        {data && (
          <>
            <OpsCommandCenter data={data} health={health} healthLoading={healthLoading} onRefreshHealth={() => loadHealth(true)} />

            <Panel title="로컬 운영 상태">
              <OperationsPanel operations={data.operations} />
            </Panel>

            <section className="grid grid-cols-1 gap-3 md:grid-cols-3">
              <OpsLinkCard href="/ops/jobs" title="작업 이력" description="실패 작업 재시도, 실행 중 작업 취소, payload/result 상세 확인" />
              <OpsLinkCard href="/ops/failures" title="발행 실패 이력" description="세션·셀렉터·이미지·예약·에디터·네트워크별 다음 조치 확인" />
              <OpsLinkCard href="/" title="발행대기 목록" description="예약 취소 후 ready 상태로 돌아온 글을 메인 발행대기에서 확인" />
            </section>

            <Panel title="시스템 헬스 체크">
              <HealthPanel health={health} loading={healthLoading} onRefresh={() => loadHealth(true)} />
            </Panel>

            <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              <Panel title="LLM 사용량">
                <UsageTable rows={data.usage} />
              </Panel>
              <Panel title="모델별 사용량">
                <UsageModelTable rows={data.usageByModel} />
              </Panel>
            </section>

            <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              <Panel title="최근 14일 사용량">
                <UsageDayTable rows={data.usageByDay} />
              </Panel>
              <Panel title="작업 상태">
                <JobStatus
                  rows={data.jobs}
                  staleJobs={data.staleJobs}
                  cancelling={cancellingStaleJobs}
                  onCancelStale={cancelStaleJobs}
                />
              </Panel>
            </section>

            <Panel title="발행 결과 확인 필요">
              <UnresolvedPublishItemsTable
                rows={data.unresolvedPublishItems}
                resolvingItemId={resolvingPublishItemId}
                onResolve={resolveUncertainPublish}
              />
            </Panel>

            <Panel title="발행 검증 대기">
              <PendingPublishChecksTable
                rows={data.pendingPublishChecks}
                verifying={verifying}
                onVerify={verifyPublished}
              />
            </Panel>

            <Panel title="다가오는 예약 발행">
              <div className="mb-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
                예약 취소 전 티스토리 관리자에서 실제 예약글을 먼저 삭제해야 합니다. 삭제 확인 메모를 남긴 뒤 앱 상태를 발행대기로 되돌립니다.
              </div>
              <UpcomingScheduledTable
                rows={data.upcomingScheduled}
                unschedulingDraftId={unschedulingDraftId}
                onUnschedule={unschedulePost}
              />
            </Panel>

            <Panel title="GSC 업데이트 큐">
              <RefreshTasksTable
                rows={refreshTaskRows.length || refreshTaskStatusFilter ? refreshTaskRows : data.refreshTasks}
                counts={refreshTaskCounts}
                statusFilter={refreshTaskStatusFilter}
                loading={refreshTasksLoading}
                updatingId={updatingRefreshTaskId}
                onStatusFilter={changeRefreshTaskStatusFilter}
                onUpdateStatus={updateRefreshTaskStatus}
              />
            </Panel>

            <Panel title={<span className="flex items-center gap-2">최근 작업 이력 <Link href="/ops/jobs" className="text-xs font-normal text-blue-600 hover:underline">전체 보기</Link></span>}>
              <JobsTable
                rows={jobRows.length || jobStatusFilter || jobTypeFilter ? jobRows : data.recentJobs}
                types={jobTypes}
                statuses={jobStatuses}
                statusFilter={jobStatusFilter}
                typeFilter={jobTypeFilter}
                loading={jobLoading}
                retryingJobId={retryingJobId}
                cancellingJobId={cancellingJobId}
                onStatusFilter={changeJobStatusFilter}
                onTypeFilter={changeJobTypeFilter}
                onRetry={retryJob}
                onCancel={cancelJob}
              />
            </Panel>

            <Panel title="최근 DB 백업">
              <BackupsTable
                rows={data.backups}
                verifying={verifyingBackup}
                restoring={restoringBackup}
                deleting={deletingBackup}
                restoreBlocked={data.operations.worker.status === "running"}
                onVerify={verifyBackup}
                onRestore={restoreBackup}
                onDelete={deleteBackup}
              />
            </Panel>

            <Panel title={<span className="flex items-center gap-2">최근 발행 실패 <Link href="/ops/failures" className="text-xs font-normal text-blue-600 hover:underline">유형별 가이드 보기</Link></span>}>
              <FailuresTable
                rows={failureRows.length || failureTypeFilter ? failureRows : data.failures}
                types={failureTypes}
                typeFilter={failureTypeFilter}
                loading={failuresLoading}
                onTypeFilter={changeFailureTypeFilter}
              />
            </Panel>
          </>
        )}
      </main>
    </div>
  );
}

function OpsCommandCenter({
  data,
  health,
  healthLoading,
  onRefreshHealth,
}: {
  data: OpsSummary;
  health: HealthResponse | null;
  healthLoading: boolean;
  onRefreshHealth: () => void;
}) {
  const runningJobs = data.jobs.find((row) => row.status === "running")?.count ?? 0;
  const failedJobs = data.jobs.find((row) => row.status === "failed")?.count ?? 0;
  const downServices = health?.services.filter((service) => service.status === "down").length ?? 0;
  const warnServices = health?.services.filter((service) => service.status === "warn").length ?? 0;
  const latestFailure = data.failures[0];
  const operationsDown = data.operations.backup.freshness === "down" || data.operations.storage.data.status === "down" || data.operations.storage.backup.status === "down";
  const operationsWarn = data.operations.backup.freshness !== "ok" || data.operations.worker.status !== "running" || data.operations.workerFreshness.state === "stale" || data.operations.storage.data.status === "warn" || data.operations.storage.backup.status === "warn";
  const statusTone = downServices > 0 || data.failures.length > 0 || operationsDown ? "red" : warnServices > 0 || data.staleJobs > 0 || operationsWarn ? "amber" : "emerald";
  return (
    <section className="overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className={`px-5 py-6 text-white sm:px-6 ${statusTone === "red" ? "bg-gradient-to-br from-red-950 via-zinc-950 to-zinc-900" : statusTone === "amber" ? "bg-gradient-to-br from-amber-900 via-zinc-950 to-zinc-900" : "bg-gradient-to-br from-emerald-950 via-zinc-950 to-zinc-900"}`}>
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <p className="text-sm font-semibold uppercase tracking-[0.2em] text-white/60">Operations Command</p>
            <h2 className="mt-2 text-3xl font-black tracking-tight sm:text-4xl">
              {statusTone === "red" ? "조치 필요" : statusTone === "amber" ? "주의 상태" : "운영 정상"}
            </h2>
            <p className="mt-2 max-w-2xl text-sm leading-6 text-zinc-300">
              자동 발행에 영향을 주는 세션, 헬스, 실패, 예약 상태를 우선 확인합니다.
            </p>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:min-w-[560px]">
            <OpsMetric label="서비스 down" value={downServices} tone={downServices > 0 ? "red" : "emerald"} />
            <OpsMetric label="서비스 warn" value={warnServices} tone={warnServices > 0 ? "amber" : "emerald"} />
            <OpsMetric label="최근 실패" value={data.failures.length} tone={data.failures.length > 0 ? "red" : "emerald"} />
            <OpsMetric label="다가오는 예약" value={data.upcomingScheduled.length} tone="blue" />
          </div>
        </div>
      </div>
      <div className="grid grid-cols-1 gap-4 p-5 lg:grid-cols-[1fr_1fr]">
        <div className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-lg font-black text-zinc-900 dark:text-zinc-100">헬스 핵심</h3>
            <button
              onClick={onRefreshHealth}
              disabled={healthLoading}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-zinc-300 px-3 py-1.5 text-sm font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${healthLoading ? "animate-spin" : ""}`} /> 재검사
            </button>
          </div>
          <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
            {(health?.services ?? []).slice(0, 6).map((service) => (
              <div key={service.id} className="rounded-lg bg-zinc-50 p-3 dark:bg-zinc-800">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-bold text-zinc-900 dark:text-zinc-100">{service.label}</span>
                  <HealthPill status={service.status} />
                </div>
                <p className="mt-1 line-clamp-2 text-xs text-zinc-500 dark:text-zinc-400">{service.detail}</p>
              </div>
            ))}
          </div>
        </div>
        <div className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
          <h3 className="text-lg font-black text-zinc-900 dark:text-zinc-100">즉시 확인</h3>
          <div className="mt-3 grid grid-cols-2 gap-3">
            <StatusTile label="실행 중 작업" value={runningJobs} danger={runningJobs > 0} />
            <StatusTile label="실패 작업" value={failedJobs} danger={failedJobs > 0} />
            <StatusTile label="오래된 작업" value={data.staleJobs} danger={data.staleJobs > 0} />
            <StatusTile label="검증 대기" value={data.pendingPublishChecks.length} danger={data.pendingPublishChecks.length > 0} />
          </div>
          {latestFailure ? (
            <div className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 dark:border-red-900 dark:bg-red-950/50">
              <div className="text-sm font-bold text-red-900 dark:text-red-100">최근 실패: {latestFailure.failure_type}</div>
              <p className="mt-1 line-clamp-2 text-xs text-red-700 dark:text-red-200">{latestFailure.error}</p>
              <Link href="/ops/failures" className="mt-2 inline-flex text-sm font-semibold text-red-700 underline dark:text-red-200">실패 가이드 보기</Link>
            </div>
          ) : (
            <p className="mt-4 rounded-lg bg-emerald-50 p-3 text-sm font-medium text-emerald-800 dark:bg-emerald-950 dark:text-emerald-100">최근 발행 실패가 없습니다.</p>
          )}
        </div>
      </div>
    </section>
  );
}

function OpsMetric({ label, value, tone }: { label: string; value: number; tone: "red" | "amber" | "emerald" | "blue" }) {
  const tones = {
    red: "bg-red-500/15 text-red-100 ring-red-300/30",
    amber: "bg-amber-500/15 text-amber-100 ring-amber-300/30",
    emerald: "bg-emerald-500/15 text-emerald-100 ring-emerald-300/30",
    blue: "bg-blue-500/15 text-blue-100 ring-blue-300/30",
  } as const;
  return (
    <div className={`rounded-xl p-3 ring-1 ${tones[tone]}`}>
      <div className="text-xs font-semibold text-white/70">{label}</div>
      <div className="mt-1 text-2xl font-black tabular-nums">{value}</div>
    </div>
  );
}

function HealthPill({ status }: { status: HealthService["status"] }) {
  const tones = {
    ok: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-100",
    warn: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-100",
    down: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-100",
    off: "bg-zinc-200 text-zinc-700 dark:bg-zinc-700 dark:text-zinc-100",
  } as const;
  return <span className={`rounded-full px-2 py-0.5 text-xs font-black ${tones[status]}`}>{status}</span>;
}

function StatusTile({ label, value, danger }: { label: string; value: number; danger?: boolean }) {
  return (
    <div className={`rounded-lg p-3 ${danger ? "bg-red-50 text-red-900 dark:bg-red-950 dark:text-red-100" : "bg-zinc-50 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100"}`}>
      <div className="text-xs font-medium opacity-70">{label}</div>
      <div className="mt-1 text-xl font-black tabular-nums">{value}</div>
    </div>
  );
}

function OperationsPanel({ operations }: { operations: OperationsStatus }) {
  const backup = operations.backup;
  const storage = operations.storage;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <OperationCard
          label="Worker"
          // 워커가 살아 있어도 옛 코드로 돌면 발행이 옛 경로를 탄다 → stale은 경고로 올린다.
          status={operations.worker.status === "running" && operations.workerFreshness.state !== "stale" ? "ok" : "warn"}
          value={
            operations.workerFreshness.state === "stale"
              ? "재시작 필요"
              : workerStatusLabel(operations.worker.status)
          }
          detail={
            operations.workerFreshness.state === "stale"
              ? operations.workerFreshness.detail
              : operations.worker.heartbeatAt
                ? `마지막 heartbeat ${new Date(operations.worker.heartbeatAt).toLocaleString()}`
                : "heartbeat 기록 없음"
          }
        />
        <OperationCard
          label="자동 DB 백업"
          status={backup.freshness === "unknown" ? "warn" : backup.freshness}
          value={backup.latestAutomatic ? `${backup.ageHours?.toFixed(1)}시간 전` : "백업 없음"}
          detail={backup.scheduler?.lastError ?? backup.latestAutomatic?.name ?? "worker 시작 후 자동 생성"}
        />
        <OperationCard
          label="보존 현황"
          status="ok"
          value={`자동 ${backup.automaticCount}개`}
          detail={`수동 ${backup.manualCount} · 복구 전 ${backup.preRestoreCount} · ${formatBytes(backup.totalBytes)}`}
        />
      </div>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <VolumeCard label="데이터 디스크" volume={storage.data} />
        <VolumeCard label={storage.sameFilesystem ? "백업 디스크 (데이터와 동일)" : "백업 디스크"} volume={storage.backup} />
      </div>
      <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
        <StorageItem label="SQLite" bytes={storage.breakdown.databaseBytes} />
        <StorageItem label="썸네일" bytes={storage.breakdown.thumbnailsBytes} />
        <StorageItem label="실패 진단" bytes={storage.breakdown.failuresBytes} />
        <StorageItem label="DB 백업" bytes={storage.breakdown.backupsBytes} />
      </div>
      <p className="text-xs leading-relaxed text-zinc-500">
        자동 백업은 SQLite DB만 포함합니다. 썸네일, 실패 진단, 로그인 세션은 포함하지 않습니다. 자동 파일만 최근 14일 일별본과 이전 8주 주별본 정책으로 정리됩니다.
      </p>
    </div>
  );
}

function OperationCard({ label, status, value, detail }: { label: string; status: "ok" | "warn" | "down"; value: string; detail: string }) {
  const tone = status === "ok" ? "border-emerald-200 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950/40" : status === "warn" ? "border-amber-200 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/40" : "border-red-200 bg-red-50 dark:border-red-900 dark:bg-red-950/40";
  return (
    <div className={`rounded-lg border p-3 ${tone}`}>
      <div className="text-xs font-semibold text-zinc-500">{label}</div>
      <div className="mt-1 text-lg font-black">{value}</div>
      <div className="mt-1 break-all text-xs text-zinc-500">{detail}</div>
    </div>
  );
}

function VolumeCard({ label, volume }: { label: string; volume: OperationsStatus["storage"]["data"] }) {
  return (
    <div className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-bold">{label}</span>
        <span className={volume.status === "ok" ? "text-emerald-600" : volume.status === "warn" ? "text-amber-600" : "text-red-600"}>{volume.status}</span>
      </div>
      <div className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
        {volume.freeBytes === null ? volume.error ?? "용량 확인 실패" : `${formatBytes(volume.freeBytes)} 여유 (${volume.freePercent?.toFixed(1)}%)`}
      </div>
      <div className="mt-1 break-all font-mono text-[10px] text-zinc-400">{volume.path}</div>
    </div>
  );
}

function StorageItem({ label, bytes }: { label: string; bytes: number }) {
  return <div className="rounded-lg bg-zinc-100 p-3 dark:bg-zinc-800"><div className="text-zinc-500">{label}</div><div className="mt-1 font-bold tabular-nums">{formatBytes(bytes)}</div></div>;
}

function workerStatusLabel(status: OperationsStatus["worker"]["status"]): string {
  return { running: "실행 중", stale: "heartbeat 지연", stopped: "중지됨", unknown: "확인 불가" }[status];
}

function OpsLinkCard({ href, title, description }: { href: string; title: string; description: string }) {
  return (
    <Link href={href} className="rounded-lg border bg-white p-4 hover:bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:bg-zinc-800">
      <div className="text-sm font-semibold text-zinc-800 dark:text-zinc-100">{title}</div>
      <p className="mt-1 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">{description}</p>
    </Link>
  );
}

function Panel({ title, children }: { title: React.ReactNode; children: React.ReactNode }) {
  return (
    <details open className="group">
      <summary className="mb-2 cursor-pointer list-none text-sm font-semibold text-zinc-700 marker:hidden dark:text-zinc-300">
        <span className="inline-flex items-center gap-1.5">
          <span className="text-zinc-400 group-open:rotate-90">›</span>
          {title}
        </span>
      </summary>
      {children}
    </details>
  );
}

function HealthPanel({
  health,
  loading,
  onRefresh,
}: {
  health: HealthResponse | null;
  loading: boolean;
  onRefresh: () => void;
}) {
  const services = health?.services ?? [];
  return (
    <div className="rounded-lg border bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex items-center justify-between border-b px-3 py-2 dark:border-zinc-800">
        <div className="text-xs text-zinc-500">
          {loading ? "확인 중..." : health ? `마지막 확인 ${new Date(health.fetchedAt).toLocaleString()}` : "아직 확인 전"}
        </div>
        <button
          onClick={onRefresh}
          disabled={loading}
          className="inline-flex items-center gap-1 rounded-md border border-zinc-300 px-2 py-1 text-[11px] hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
        >
          <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} /> 재검사
        </button>
      </div>
      {services.length === 0 ? (
        <Empty>헬스 체크 데이터가 없습니다.</Empty>
      ) : (
        <div className="grid grid-cols-1 gap-2 p-3 md:grid-cols-2 xl:grid-cols-3">
          {services.map((service) => (
            <div key={service.id} className="rounded-md border border-zinc-200 p-2 text-xs dark:border-zinc-800">
              <div className="flex items-center justify-between gap-2">
                <div className="font-medium">{service.label}</div>
                <HealthBadge status={service.status} />
              </div>
              <div className="mt-1 line-clamp-2 text-[11px] text-zinc-500 dark:text-zinc-400">{service.detail}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function HealthBadge({ status }: { status: HealthService["status"] }) {
  const tones: Record<HealthService["status"], string> = {
    ok: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-200",
    warn: "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-200",
    down: "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-200",
    off: "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300",
  };
  const labels: Record<HealthService["status"], string> = {
    ok: "정상",
    warn: "주의",
    down: "장애",
    off: "꺼짐",
  };
  return <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${tones[status]}`}>{labels[status]}</span>;
}

function UsageTable({ rows }: { rows: UsageRow[] }) {
  return <SimpleTable headers={["기능", "호출", "입력", "출력", "캐시 읽기"]} rows={rows.map((row) => [row.feature, row.calls, row.input_tokens, row.output_tokens, row.cache_read_tokens])} />;
}

function UsageDayTable({ rows }: { rows: UsageDayRow[] }) {
  return <SimpleTable headers={["일자", "호출", "입력", "출력", "총 토큰"]} rows={rows.map((row) => [row.day, row.calls, row.input_tokens, row.output_tokens, totalTokens(row)])} />;
}

function UsageModelTable({ rows }: { rows: UsageModelRow[] }) {
  return <SimpleTable headers={["모델", "호출", "입력", "출력", "총 토큰"]} rows={rows.map((row) => [shortModelName(row.model), row.calls, row.input_tokens, row.output_tokens, totalTokens(row)])} />;
}

function JobStatus({
  rows,
  staleJobs,
  cancelling,
  onCancelStale,
}: {
  rows: { status: string; count: number }[];
  staleJobs: number;
  cancelling: boolean;
  onCancelStale: () => void;
}) {
  const tableRows: (string | number)[][] = rows.map((row) => [row.status, row.count]);
  if (staleJobs > 0) tableRows.push(["stale / lease expired", staleJobs]);
  return (
    <div className="space-y-2">
      <SimpleTable headers={["상태", "개수"]} rows={tableRows} />
      {staleJobs > 0 && (
        <button
          onClick={onCancelStale}
          disabled={cancelling}
          className="rounded-md border border-amber-300 px-2.5 py-1 text-xs font-medium text-amber-700 hover:bg-amber-50 disabled:opacity-50 dark:border-amber-900 dark:text-amber-300 dark:hover:bg-amber-950"
        >
          {cancelling ? "복구 중" : `오래된 작업 ${staleJobs}개 복구`}
        </button>
      )}
    </div>
  );
}

function UpcomingScheduledTable({
  rows,
  unschedulingDraftId,
  onUnschedule,
}: {
  rows: ScheduledPostRow[];
  unschedulingDraftId: number | null;
  onUnschedule: (row: ScheduledPostRow) => void;
}) {
  if (rows.length === 0) return <Empty>다가오는 예약 발행이 없습니다.</Empty>;
  return (
    <div className="overflow-hidden rounded-lg border bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <table className="w-full text-xs">
        <thead className="bg-zinc-50 text-left text-[10px] uppercase tracking-wide text-zinc-500 dark:bg-zinc-950">
          <tr>
            <th className="px-3 py-2">예약 시각</th>
            <th className="px-3 py-2">글</th>
            <th className="px-3 py-2">URL</th>
            <th className="px-3 py-2 text-right">취소</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.topic_id}-${row.draft_id}`} className="border-t dark:border-zinc-800">
              <td className="px-3 py-2 whitespace-nowrap text-zinc-500">{new Date(row.scheduled_at).toLocaleString()}</td>
              <td className="max-w-[460px] px-3 py-2">
                <Link href={`/edit/${row.draft_id}`} className="line-clamp-1 font-medium text-emerald-700 hover:underline dark:text-emerald-300">
                  {row.title ?? `Draft #${row.draft_id}`}
                </Link>
              </td>
              <td className="max-w-[360px] px-3 py-2 text-zinc-500">
                {row.tistory_url ? (
                  <a href={row.tistory_url} target="_blank" rel="noreferrer" className="line-clamp-1 text-blue-600 hover:underline">
                    {row.tistory_url}
                  </a>
                ) : (
                  "예약 URL 미확정"
                )}
              </td>
              <td className="px-3 py-2 text-right">
                <button
                  onClick={() => onUnschedule(row)}
                  disabled={unschedulingDraftId !== null}
                  className="rounded-md border border-amber-300 px-2 py-1 text-[11px] font-medium text-amber-700 hover:bg-amber-50 disabled:opacity-50 dark:border-amber-900 dark:text-amber-300 dark:hover:bg-amber-950"
                >
                  {unschedulingDraftId === row.draft_id ? "취소 중" : "예약 취소"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function UnresolvedPublishItemsTable({
  rows,
  resolvingItemId,
  onResolve,
}: {
  rows: UnresolvedPublishItem[];
  resolvingItemId: number | null;
  onResolve: (row: UnresolvedPublishItem, outcome: "confirmed_scheduled" | "confirmed_absent") => void;
}) {
  if (rows.length === 0) return <Empty>수동 확인이 필요한 발행 항목이 없습니다.</Empty>;
  return (
    <div className="space-y-2">
      <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
        임시저장함과 전체 글 목록(예약/공개/비공개)을 모두 직접 확인하세요. 임시저장은 번호를 확인해 인계 대기열로 복구합니다.
        발행 의도가 없는 복구 항목의 예약 확인에는 실제 URL과 시각이 필요합니다. 두 목록 모두 없을 때만 다시 발행대기로 돌리세요.
      </div>
      <div className="overflow-x-auto rounded-lg border border-amber-200 bg-white dark:border-amber-900 dark:bg-zinc-900">
        <table className="w-full text-xs">
          <thead className="bg-amber-50 text-left text-[10px] uppercase tracking-wide text-amber-700 dark:bg-amber-950 dark:text-amber-300">
            <tr>
              <th className="px-3 py-2">항목</th>
              <th className="px-3 py-2">예약 시각</th>
              <th className="px-3 py-2">오류/진단</th>
              <th className="px-3 py-2 text-right">확정</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const terminal = ["succeeded", "failed", "cancelled"].includes(row.job_status);
              return (
                <tr key={row.id} className="border-t border-amber-100 align-top dark:border-amber-900">
                  <td className="px-3 py-2">
                    <Link href={`/edit/${row.draft_id}`} className="font-medium text-emerald-700 hover:underline dark:text-emerald-300">{row.title}</Link>
                    <div className="mt-0.5 text-[10px] text-zinc-400">item #{row.id} · job #{row.job_id} ({row.job_status})</div>
                    {row.tistory_url && <a href={row.tistory_url} target="_blank" rel="noreferrer" className="mt-1 block max-w-72 truncate text-[11px] text-blue-600 hover:underline">{row.tistory_url}</a>}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-zinc-500">{new Date(row.scheduled_at).toLocaleString()}</td>
                  <td className="max-w-[420px] px-3 py-2 text-zinc-600 dark:text-zinc-400">
                    <div>{row.error ?? row.schedule_verification_detail ?? "결과 확인 실패"}</div>
                    {row.diagnostics_dir && <div className="mt-1 break-all font-mono text-[10px] text-zinc-400">{row.diagnostics_dir}</div>}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap justify-end gap-2">
                      <button onClick={() => onResolve(row, "confirmed_scheduled")}
                        disabled={!terminal || resolvingItemId !== null}
                        className="rounded-md bg-emerald-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50">
                        {resolvingItemId === row.id ? "처리 중" : "저장/예약 확인"}
                      </button>
                      <button onClick={() => onResolve(row, "confirmed_absent")}
                        disabled={!terminal || resolvingItemId !== null}
                        className="rounded-md border border-amber-400 px-2 py-1 text-[11px] font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50 dark:text-amber-200 dark:hover:bg-amber-950">
                        두 목록 모두 없음
                      </button>
                    </div>
                    {!terminal && <div className="mt-1 text-right text-[10px] text-zinc-400">작업 종료 대기</div>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function BackupsTable({
  rows,
  verifying,
  restoring,
  deleting,
  restoreBlocked,
  onVerify,
  onRestore,
  onDelete,
}: {
  rows: BackupRow[];
  verifying: string | null;
  restoring: string | null;
  deleting: string | null;
  restoreBlocked: boolean;
  onVerify: (row: BackupRow) => void;
  onRestore: (row: BackupRow) => void;
  onDelete: (row: BackupRow) => void;
}) {
  if (rows.length === 0) return <Empty>아직 생성된 백업이 없습니다.</Empty>;
  return (
    <div className="overflow-hidden rounded-lg border bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <table className="w-full text-xs">
        <thead className="bg-zinc-50 text-left text-[10px] uppercase tracking-wide text-zinc-500 dark:bg-zinc-950">
          <tr>
            <th className="px-3 py-2">파일</th>
            <th className="px-3 py-2">종류</th>
            <th className="px-3 py-2 text-right">크기</th>
            <th className="px-3 py-2">생성일</th>
            <th className="px-3 py-2">경로</th>
            <th className="px-3 py-2 text-right">복구</th>
            <th className="px-3 py-2 text-right">검증</th>
            <th className="px-3 py-2 text-right">삭제</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.name} className="border-t dark:border-zinc-800">
              <td className="px-3 py-2 font-medium">{row.name}</td>
              <td className="px-3 py-2 text-zinc-500">{backupKindLabel(row.kind)}</td>
              <td className="px-3 py-2 text-right tabular-nums">{formatBytes(row.size)}</td>
              <td className="px-3 py-2 text-zinc-500">{new Date(row.createdAt).toLocaleString()}</td>
              <td className="max-w-[460px] px-3 py-2 text-zinc-500"><span className="line-clamp-1">{row.path}</span></td>
              <td className="px-3 py-2 text-right">
                <button
                  onClick={() => onRestore(row)}
                  disabled={restoreBlocked || verifying !== null || restoring !== null || deleting !== null}
                  title={restoreBlocked ? "worker를 중지한 뒤 복구할 수 있습니다." : undefined}
                  className="rounded-md border border-red-300 px-2 py-1 text-[11px] font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-900 dark:text-red-300 dark:hover:bg-red-950"
                >
                  {restoring === row.name ? "복구 중" : "복구"}
                </button>
              </td>
              <td className="px-3 py-2 text-right">
                <button
                  onClick={() => onVerify(row)}
                  disabled={verifying !== null || restoring !== null || deleting !== null}
                  className="rounded-md border border-blue-300 px-2 py-1 text-[11px] font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50 dark:border-blue-900 dark:text-blue-300 dark:hover:bg-blue-950"
                >
                  {verifying === row.name ? "검증 중" : "검증"}
                </button>
              </td>
              <td className="px-3 py-2 text-right">
                <button
                  onClick={() => onDelete(row)}
                  disabled={verifying !== null || restoring !== null || deleting !== null}
                  className="rounded-md border border-zinc-300 px-2 py-1 text-[11px] font-medium text-zinc-600 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                >
                  {deleting === row.name ? "삭제 중" : "삭제"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function backupKindLabel(kind: BackupRow["kind"]): string {
  return { automatic: "자동", manual: "수동", "pre-restore": "복구 전" }[kind];
}

function RefreshTasksTable({
  rows,
  counts,
  statusFilter,
  loading,
  updatingId,
  onStatusFilter,
  onUpdateStatus,
}: {
  rows: RefreshTaskRow[];
  counts: { status: string; count: number }[];
  statusFilter: string;
  loading: boolean;
  updatingId: number | null;
  onStatusFilter: (value: string) => void;
  onUpdateStatus: (id: number, status: string) => void;
}) {
  const countMap = Object.fromEntries(counts.map((item) => [item.status, item.count]));
  if (!loading && rows.length === 0 && counts.length === 0) return <Empty>등록된 업데이트 작업이 없습니다.</Empty>;
  return (
    <div className="overflow-hidden rounded-lg border bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex flex-col gap-2 border-b bg-zinc-50 px-3 py-2 dark:border-zinc-800 dark:bg-zinc-950 sm:flex-row sm:items-center sm:justify-between">
        <div className="text-xs text-zinc-500">
          {loading ? "불러오는 중..." : `${rows.length}개 표시`} · 대기 {countMap.queued ?? 0} · 진행 {countMap.in_progress ?? 0} · 완료 {countMap.done ?? 0} · 보류 {countMap.snoozed ?? 0}
        </div>
        <select
          value={statusFilter}
          onChange={(event) => onStatusFilter(event.target.value)}
          className="w-fit rounded-md border border-zinc-300 bg-white px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900"
        >
          <option value="">모든 상태</option>
          {(["queued", "in_progress", "done", "snoozed"] as const).map((status) => (
            <option key={status} value={status}>{refreshTaskStatusLabel(status)}</option>
          ))}
        </select>
      </div>
      {rows.length === 0 ? <Empty>해당 상태의 업데이트 작업이 없습니다.</Empty> : null}
      {rows.length > 0 && (
      <table className="w-full text-xs">
        <thead className="bg-zinc-50 text-left text-[10px] uppercase tracking-wide text-zinc-500 dark:bg-zinc-950">
          <tr>
            <th className="px-3 py-2">페이지</th>
            <th className="px-3 py-2">연결 글</th>
            <th className="px-3 py-2">상태</th>
            <th className="px-3 py-2 text-right">노출</th>
            <th className="px-3 py-2 text-right">CTR</th>
            <th className="px-3 py-2 text-right">순위</th>
            <th className="px-3 py-2">이유</th>
            <th className="px-3 py-2 text-right">상태 변경</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} className="border-t dark:border-zinc-800">
              <td className="max-w-[420px] px-3 py-2">
                <a href={row.page} target="_blank" rel="noreferrer" className="line-clamp-1 font-medium text-blue-600 hover:underline">
                  {row.page.replace(/^https?:\/\/[^/]+/, "") || row.page}
                </a>
              </td>
              <td className="max-w-[260px] px-3 py-2">
                {row.draft_id ? (
                  <Link href={`/edit/${row.draft_id}?refreshTask=${row.id}`} className="line-clamp-1 font-medium text-emerald-700 hover:underline dark:text-emerald-300">
                    {row.draft_title ?? `Draft #${row.draft_id}`}
                  </Link>
                ) : (
                  <span className="text-zinc-400">매칭 없음</span>
                )}
              </td>
              <td className="px-3 py-2"><StatusBadge status={row.status} /></td>
              <td className="px-3 py-2 text-right tabular-nums">{row.impressions}</td>
              <td className="px-3 py-2 text-right tabular-nums">{(row.ctr * 100).toFixed(1)}%</td>
              <td className="px-3 py-2 text-right tabular-nums">{row.position.toFixed(1)}</td>
              <td className="px-3 py-2 text-zinc-600 dark:text-zinc-400">{row.reasons.join(" · ") || "-"}</td>
              <td className="px-3 py-2 text-right">
                <div className="flex justify-end gap-1">
                  {(["in_progress", "done", "snoozed"] as const).map((status) => (
                    <button
                      key={status}
                      onClick={() => onUpdateStatus(row.id, status)}
                      disabled={updatingId !== null || row.status === status}
                      className="rounded-md border border-zinc-300 px-1.5 py-0.5 text-[11px] hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
                    >
                      {updatingId === row.id ? "변경 중" : refreshTaskStatusLabel(status)}
                    </button>
                  ))}
                  {row.status !== "queued" && (
                    <button
                      onClick={() => onUpdateStatus(row.id, "queued")}
                      disabled={updatingId !== null}
                      className="rounded-md border border-zinc-300 px-1.5 py-0.5 text-[11px] hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
                    >
                      {updatingId === row.id ? "변경 중" : "대기"}
                    </button>
                  )}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      )}
    </div>
  );
}

function PendingPublishChecksTable({
  rows,
  verifying,
  onVerify,
}: {
  rows: PendingPublishCheck[];
  verifying: boolean;
  onVerify: () => void;
}) {
  if (rows.length === 0) return <Empty>예약 시간이 지난 미검증 글이 없습니다.</Empty>;
  return (
    <div className="overflow-hidden rounded-lg border border-amber-200 bg-white dark:border-amber-900 dark:bg-zinc-900">
      <div className="flex items-center justify-between border-b border-amber-100 bg-amber-50 px-3 py-2 dark:border-amber-900 dark:bg-amber-950">
        <p className="text-xs text-amber-800 dark:text-amber-200">
          예약 시간이 지났지만 아직 실제 발행 확인이 끝나지 않은 글입니다.
        </p>
        <button
          onClick={onVerify}
          disabled={verifying}
          className="rounded-md bg-amber-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-amber-700 disabled:opacity-50"
        >
          {verifying ? "검증 중" : "발행 확인 재검증"}
        </button>
      </div>
      <table className="w-full text-xs">
        <thead className="bg-amber-50 text-left text-[10px] uppercase tracking-wide text-amber-700 dark:bg-amber-950 dark:text-amber-300">
          <tr>
            <th className="px-3 py-2">글</th>
            <th className="px-3 py-2">예약 시각</th>
            <th className="px-3 py-2">URL</th>
            <th className="px-3 py-2">조치</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.topic_id}-${row.draft_id}`} className="border-t border-amber-100 dark:border-amber-900">
              <td className="px-3 py-2 font-medium">{row.title ?? `Draft #${row.draft_id}`}</td>
              <td className="px-3 py-2 text-zinc-500">{new Date(row.scheduled_at).toLocaleString()}</td>
              <td className="max-w-[360px] px-3 py-2 text-zinc-500">
                {row.tistory_url ? (
                  <a href={row.tistory_url} target="_blank" rel="noreferrer" className="line-clamp-1 text-blue-600 hover:underline">
                    {row.tistory_url}
                  </a>
                ) : (
                  "저장된 URL 없음"
                )}
              </td>
              <td className="px-3 py-2 text-zinc-600 dark:text-zinc-400">
                재검증 버튼으로 URL/RSS 확인 후 자동 전환
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SimpleTable({ headers, rows }: { headers: string[]; rows: (string | number)[][] }) {
  if (rows.length === 0) return <Empty>데이터가 없습니다.</Empty>;
  return (
    <div className="overflow-hidden rounded-lg border bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <table className="w-full text-xs">
        <thead className="bg-zinc-50 text-left text-[10px] uppercase tracking-wide text-zinc-500 dark:bg-zinc-950">
          <tr>{headers.map((header) => <th key={header} className="px-3 py-2">{header}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index} className="border-t dark:border-zinc-800">
              {row.map((cell, cellIndex) => <td key={cellIndex} className="px-3 py-2 tabular-nums">{cell}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="rounded-lg border border-dashed bg-white px-3 py-6 text-center text-xs text-zinc-400 dark:border-zinc-700 dark:bg-zinc-900">{children}</div>;
}

function StatusBadge({ status }: { status: string }) {
  const tone = status === "succeeded" || status === "done" ? "bg-emerald-100 text-emerald-700" : status === "failed" ? "bg-red-100 text-red-700" : status === "running" || status === "in_progress" ? "bg-blue-100 text-blue-700" : status === "snoozed" ? "bg-amber-100 text-amber-700" : "bg-zinc-100 text-zinc-600";
  return <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${tone}`}>{refreshTaskStatusLabel(status)}</span>;
}

function refreshTaskStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    queued: "대기",
    in_progress: "진행 중",
    done: "완료",
    snoozed: "보류",
    pending: "대기",
    running: "실행 중",
    succeeded: "성공",
    failed: "실패",
    cancelled: "취소",
  };
  return labels[status] ?? status;
}

function totalTokens(row: Pick<UsageRow, "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_create_tokens">): number {
  return row.input_tokens + row.output_tokens + row.cache_read_tokens + row.cache_create_tokens;
}

function shortModelName(model: string): string {
  return model.replace(/^.*\//, "").replace(/^anthropic\./, "");
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}
