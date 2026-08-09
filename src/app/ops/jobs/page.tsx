"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { JobsTable } from "@/components/OpsTables";
import type { JobRow } from "@/lib/ops-types";
import { cancelOpsJob, listOpsJobs, retryOpsJob } from "@/lib/client-api";

export default function OpsJobsPage() {
  const [rows, setRows] = useState<JobRow[]>([]);
  const [types, setTypes] = useState<string[]>([]);
  const [statuses, setStatuses] = useState<string[]>([]);
  const [statusFilter, setStatusFilter] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [retryingJobId, setRetryingJobId] = useState<number | null>(null);
  const [cancellingJobId, setCancellingJobId] = useState<number | null>(null);

  async function loadJobs(status = statusFilter, type = typeFilter) {
    setLoading(true);
    setError(null);
    try {
      const result = await listOpsJobs({ status, type, limit: 200 });
      setRows(result.jobs);
      setTypes(result.types);
      setStatuses(result.statuses);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    listOpsJobs({ status: statusFilter, type: typeFilter, limit: 200, signal: controller.signal })
      .then((result) => {
        setRows(result.jobs);
        setTypes(result.types);
        setStatuses(result.statuses);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [statusFilter, typeFilter]);

  function changeStatusFilter(value: string) {
    setLoading(true);
    setStatusFilter(value);
  }

  function changeTypeFilter(value: string) {
    setLoading(true);
    setTypeFilter(value);
  }

  async function retryJob(row: JobRow) {
    if (retryingJobId !== null) return;
    setRetryingJobId(row.id);
    setMessage(null);
    setError(null);
    try {
      const result = await retryOpsJob(row.id);
      setMessage(`#${row.id} ${row.type} 작업을 #${result.jobId}로 재대기했습니다.`);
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
    setMessage(null);
    setError(null);
    try {
      await cancelOpsJob(row.id);
      setMessage(
        row.status === "running"
          ? `#${row.id} ${row.type} 작업에 취소를 요청했습니다.`
          : `#${row.id} ${row.type} 작업을 취소 처리했습니다.`
      );
      await loadJobs();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCancellingJobId(null);
    }
  }

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950">
      <header className="border-b bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-6 py-4">
          <div className="flex items-center gap-3">
            <Link href="/ops" className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-sm text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800">
              <ArrowLeft className="h-4 w-4" /> Ops
            </Link>
            <span className="text-xs text-zinc-400">|</span>
            <h1 className="text-sm font-semibold">작업 이력</h1>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-7xl space-y-4 px-6 py-6">
        {error && <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">{error}</div>}
        {message && <div className="rounded-md border border-purple-200 bg-purple-50 p-3 text-sm text-purple-800 dark:border-purple-900 dark:bg-purple-950 dark:text-purple-200">{message}</div>}
        <JobsTable
          rows={rows}
          types={types}
          statuses={statuses}
          statusFilter={statusFilter}
          typeFilter={typeFilter}
          loading={loading}
          retryingJobId={retryingJobId}
          cancellingJobId={cancellingJobId}
          onStatusFilter={changeStatusFilter}
          onTypeFilter={changeTypeFilter}
          onRetry={retryJob}
          onCancel={cancelJob}
        />
      </main>
    </div>
  );
}
