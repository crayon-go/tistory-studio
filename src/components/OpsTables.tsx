"use client";

import { Fragment, useState } from "react";
import Link from "next/link";
import { AlertTriangle } from "lucide-react";
import type { FailureRow, JobRow } from "@/lib/ops-types";
import { publishFailureGuide } from "@/lib/publish-failure";

export function JobsTable({
  rows,
  types,
  statuses,
  statusFilter,
  typeFilter,
  loading,
  retryingJobId,
  cancellingJobId,
  onStatusFilter,
  onTypeFilter,
  onRetry,
  onCancel,
}: {
  rows: JobRow[];
  types: string[];
  statuses: string[];
  statusFilter: string;
  typeFilter: string;
  loading: boolean;
  retryingJobId: number | null;
  cancellingJobId: number | null;
  onStatusFilter: (value: string) => void;
  onTypeFilter: (value: string) => void;
  onRetry: (row: JobRow) => void;
  onCancel: (row: JobRow) => void;
}) {
  const [expandedId, setExpandedId] = useState<number | null>(null);
  return (
    <div className="overflow-hidden rounded-lg border bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex flex-col gap-2 border-b bg-zinc-50 px-3 py-2 dark:border-zinc-800 dark:bg-zinc-950 sm:flex-row sm:items-center sm:justify-between">
        <div className="text-xs text-zinc-500">
          {loading ? "작업 이력 불러오는 중..." : `${rows.length}개 작업 표시`}
        </div>
        <div className="flex flex-wrap gap-2">
          <select
            value={statusFilter}
            onChange={(event) => onStatusFilter(event.target.value)}
            className="rounded-md border border-zinc-300 bg-white px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900"
          >
            <option value="">모든 상태</option>
            {statuses.map((status) => (
              <option key={status} value={status}>{status}</option>
            ))}
          </select>
          <select
            value={typeFilter}
            onChange={(event) => onTypeFilter(event.target.value)}
            className="rounded-md border border-zinc-300 bg-white px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900"
          >
            <option value="">모든 작업</option>
            {types.map((type) => (
              <option key={type} value={type}>{type}</option>
            ))}
          </select>
        </div>
      </div>
      {rows.length === 0 ? <Empty>작업 이력이 없습니다.</Empty> : null}
      {rows.length > 0 && (
        <table className="w-full text-xs">
          <thead className="bg-zinc-50 text-left text-[10px] uppercase tracking-wide text-zinc-500 dark:bg-zinc-950">
            <tr>
              <th className="px-3 py-2">ID</th>
              <th className="px-3 py-2">작업</th>
              <th className="px-3 py-2">상태</th>
              <th className="px-3 py-2">시작</th>
              <th className="px-3 py-2">결과/오류</th>
              <th className="px-3 py-2 text-right">재시도</th>
              <th className="px-3 py-2 text-right">취소</th>
              <th className="px-3 py-2 text-right">상세</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const expanded = expandedId === row.id;
              return (
                <Fragment key={row.id}>
                  <tr className="border-t dark:border-zinc-800">
                    <td className="px-3 py-2 tabular-nums text-zinc-500">#{row.id}</td>
                    <td className="px-3 py-2 font-medium">
                      <div>{row.type}</div>
                      {row.queue_version === 1 && (
                        <div className="mt-0.5 text-[10px] font-normal text-zinc-400">
                          시도 {row.attempts}/{row.max_attempts}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex flex-wrap items-center gap-1">
                        <StatusBadge status={row.status} />
                        {row.stale === 1 && (
                          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:bg-amber-950 dark:text-amber-200">
                            오래됨
                          </span>
                        )}
                        {row.cancel_requested_at_ms !== null && (
                          <span className="rounded-full bg-orange-100 px-2 py-0.5 text-[11px] font-medium text-orange-700 dark:bg-orange-950 dark:text-orange-200">
                            취소 요청
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-2 text-zinc-500">
                      {new Date(row.started_at_ms ?? row.created_at).toLocaleString()}
                    </td>
                    <td className="max-w-[420px] px-3 py-2 text-zinc-500">
                      <span className="line-clamp-1">{jobSummary(row)}</span>
                    </td>
                    <td className="px-3 py-2 text-right">
                      {isRetryableJob(row) ? (
                        <button
                          onClick={() => onRetry(row)}
                          disabled={retryingJobId !== null}
                          className="rounded-md bg-purple-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-purple-700 disabled:opacity-50"
                        >
                          {retryingJobId === row.id ? "재시도 중" : "재시도"}
                        </button>
                      ) : (
                        <span className="text-[11px] text-zinc-400">불가</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right">
                      {isCancellableJob(row) ? (
                        <button
                          onClick={() => onCancel(row)}
                          disabled={cancellingJobId !== null || row.cancel_requested_at_ms !== null}
                          className="rounded-md border border-amber-300 px-2 py-1 text-[11px] font-medium text-amber-700 hover:bg-amber-50 disabled:opacity-50 dark:border-amber-900 dark:text-amber-300 dark:hover:bg-amber-950"
                        >
                          {cancellingJobId === row.id ? "취소 중" : "취소"}
                        </button>
                      ) : (
                        <span className="text-[11px] text-zinc-400">-</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <button
                        onClick={() => setExpandedId(expanded ? null : row.id)}
                        className="rounded-md border border-zinc-300 px-2 py-1 text-[11px] hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
                      >
                        {expanded ? "접기" : "보기"}
                      </button>
                    </td>
                  </tr>
                  {expanded && (
                    <tr className="border-t bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-950">
                      <td colSpan={8} className="space-y-2 px-3 py-3">
                        <JobDetail label="payload" value={row.payload} />
                        <JobDetail label="progress" value={row.progress} />
                        <JobDetail label="result" value={row.result} />
                        <JobDetail label="error" value={row.error} />
                        {row.queue_version === 1 && (
                          <JobDetail
                            label="lease"
                            value={JSON.stringify({
                              owner: row.lease_owner,
                              heartbeatAt: row.heartbeat_at_ms,
                              expiresAt: row.lease_expires_at_ms,
                              availableAt: row.available_at_ms,
                              retryOfId: row.retry_of_id,
                              resourceKey: row.resource_key,
                            })}
                          />
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function FailuresTable({
  rows,
  types,
  typeFilter,
  loading,
  onTypeFilter,
}: {
  rows: FailureRow[];
  types: { type: string; count: number }[];
  typeFilter: string;
  loading: boolean;
  onTypeFilter: (value: string) => void;
}) {
  const total = types.reduce((sum, item) => sum + item.count, 0);
  return (
    <div className="space-y-2">
      <div className="flex flex-col gap-2 rounded-lg border bg-white px-3 py-2 dark:border-zinc-800 dark:bg-zinc-900 sm:flex-row sm:items-center sm:justify-between">
        <div className="text-xs text-zinc-500">
          {loading ? "불러오는 중..." : `${rows.length}개 표시 · 전체 ${total}개`}
        </div>
        <select
          value={typeFilter}
          onChange={(event) => onTypeFilter(event.target.value)}
          className="w-fit rounded-md border border-zinc-300 bg-white px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900"
        >
          <option value="">모든 유형</option>
          {types.map((item) => (
            <option key={item.type} value={item.type}>{failureTypeLabel(item.type)} ({item.count})</option>
          ))}
        </select>
      </div>
      {rows.length === 0 ? <Empty>발행 실패 이력이 없습니다.</Empty> : null}
      <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
        {rows.map((row) => {
          const guide = publishFailureGuide(row.failure_type);
          return (
            <div key={row.id} className="rounded-lg border bg-white p-3 text-xs dark:border-zinc-800 dark:bg-zinc-900">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1 font-medium text-red-600 dark:text-red-300">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{row.title ?? `Draft #${row.draft_id}`}</span>
                </div>
                <span className="rounded-full bg-red-50 px-2 py-0.5 text-[10px] font-medium text-red-700 dark:bg-red-950 dark:text-red-200">
                  {guide.label}
                </span>
              </div>
              <p className="mt-1 line-clamp-2 text-zinc-600 dark:text-zinc-400">{row.error}</p>
              <div className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-2 py-1.5 text-[11px] text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
                <div className="font-semibold">다음 조치</div>
                <div className="mt-0.5">{guide.nextAction}</div>
              </div>
              {row.diagnostics_dir && (
                <div className="mt-2 space-y-1 rounded bg-zinc-50 px-2 py-1 dark:bg-zinc-950">
                  <div className="font-mono text-[10px] text-zinc-500 dark:text-zinc-400">{row.diagnostics_dir}</div>
                  <div className="flex flex-wrap gap-2 text-[11px]">
                    <a href={`/api/ops/publish-failures/${row.id}/diagnostics/metadata`} target="_blank" rel="noreferrer" className="text-blue-600 hover:underline">metadata</a>
                    <a href={`/api/ops/publish-failures/${row.id}/diagnostics/screenshot`} target="_blank" rel="noreferrer" className="text-blue-600 hover:underline">screenshot</a>
                    <a href={`/api/ops/publish-failures/${row.id}/diagnostics/html`} target="_blank" rel="noreferrer" className="text-blue-600 hover:underline">html</a>
                  </div>
                </div>
              )}
              <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-zinc-400">
                <span>{new Date(row.failed_at).toLocaleString()}</span>
                <Link href={`/edit/${row.draft_id}`} className="text-emerald-700 hover:underline dark:text-emerald-300">초안 열기</Link>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function JobDetail({ label, value }: { label: string; value: string | null }) {
  if (!value) return null;
  return (
    <div>
      <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-zinc-500">{label}</div>
      <pre className="max-h-48 overflow-auto rounded-md bg-white p-2 text-[11px] leading-relaxed text-zinc-700 dark:bg-zinc-900 dark:text-zinc-300">
        {prettyJson(value)}
      </pre>
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const tone = status === "succeeded" || status === "done" ? "bg-emerald-100 text-emerald-700" : status === "failed" ? "bg-red-100 text-red-700" : status === "running" || status === "in_progress" ? "bg-blue-100 text-blue-700" : status === "snoozed" ? "bg-amber-100 text-amber-700" : "bg-zinc-100 text-zinc-600";
  return <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${tone}`}>{statusLabel(status)}</span>;
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="rounded-lg border border-dashed bg-white px-3 py-6 text-center text-xs text-zinc-400 dark:border-zinc-700 dark:bg-zinc-900">{children}</div>;
}

function isRetryableJob(row: JobRow): boolean {
  return row.queue_version === 1 &&
    row.type !== "publish.run" &&
    row.type !== "rewrite.apply" &&
    (row.status === "failed" || row.status === "cancelled");
}

function isCancellableJob(row: JobRow): boolean {
  return row.queue_version === 1 &&
    (row.status === "pending" || row.status === "running") &&
    row.cancel_requested_at_ms === null;
}

function progressSummary(value: string | null): string | null {
  if (!value) return null;
  try {
    const progress = JSON.parse(value) as { percent?: unknown; message?: unknown };
    const message = typeof progress.message === "string" ? progress.message : null;
    const percent = typeof progress.percent === "number" ? `${progress.percent}%` : null;
    return [percent, message].filter(Boolean).join(" · ") || summarizeJson(value);
  } catch {
    return value;
  }
}

function jobSummary(row: JobRow): string {
  if (row.status === "pending" || row.status === "running") {
    return progressSummary(row.progress) ?? row.error ?? summarizeJson(row.payload) ?? "-";
  }
  return row.error ?? summarizeJson(row.result) ?? progressSummary(row.progress) ?? summarizeJson(row.payload) ?? "-";
}

function failureTypeLabel(type: string): string {
  return publishFailureGuide(type).label;
}

function statusLabel(status: string): string {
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

function summarizeJson(value: string | null): string | null {
  if (!value) return null;
  try {
    return JSON.stringify(JSON.parse(value));
  } catch {
    return value;
  }
}

function prettyJson(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}
