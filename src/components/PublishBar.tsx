"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CalendarClock, CheckCheck, Eraser, ExternalLink, Eye, Inbox, Loader2, Rocket, Square } from "lucide-react";
import type { HealthResponse } from "@/lib/ops-types";
import { fetchJson, poll } from "@/lib/client-api";

interface PublishPlanCheck {
  area: string;
  label: string;
  level: "ok" | "warn" | "block";
  detail: string;
}

interface ScheduleItem {
  draftId: number;
  topicId: number;
  title: string;
  category: string;
  scheduledAt: string;
  dayOffset?: number;
  slot?: number;
  issues?: string[];
  checks?: PublishPlanCheck[];
  blockingIssues?: number;
  warningIssues?: number;
}

type PublishItemStatus =
  | "pending"
  | "running"
  | "submitting"
  | "scheduled"
  | "failed"
  | "cancelled"
  | "uncertain";

// 'publish' = 자동으로 예약 발행까지 끝낸다. 'draft' = 티스토리 임시저장함까지만 넣고
// 사람이 관리자에서 예약 시각을 지정해 직접 발행한다(캡차 우회 불가 대응).
type PublishMode = "publish" | "draft";

interface PublishBatchItem extends ScheduleItem {
  id: number;
  position: number;
  status: PublishItemStatus;
  step: string | null;
  progress: number;
  postId: number | null;
  url: string | null;
  diagnosticsDir: string | null;
  error: string | null;
  resolutionOutcome: "confirmed_scheduled" | "confirmed_absent" | null;
  resolutionNote: string | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
  mode: PublishMode;
  handoffAt: string | null;
}

interface PublishBatch {
  id: number;
  status: "pending" | "running" | "succeeded" | "failed" | "cancelled";
  cancelRequested: boolean;
  error: string | null;
  total: number;
  completed: number;
  unresolved: number;
  resolvedScheduled: number;
  resolvedAbsent: number;
  awaitingHandoff: number;
  items: PublishBatchItem[];
}

interface HandoffItem {
  itemId: number;
  draftId: number;
  topicId: number;
  title: string;
  category: string;
  plannedAt: string;
  draftSequence: number | null;
  savedAt: string | null;
  tags: string[];
}

interface HandoffResponse {
  total: number;
  items: HandoffItem[];
  editorUrl?: string;
  draftBoxLimit?: number;
}

const TERMINAL_BATCH = new Set(["succeeded", "failed", "cancelled"]);
const TERMINAL_ITEM = new Set<PublishItemStatus>(["scheduled", "failed", "cancelled", "uncertain"]);

function fmt(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 티스토리 예약 입력창과 같은 모양(로컬 시각)으로 보여주고, 사람이 그대로 붙여넣게 한다.
function toLocalInput(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function PublishBar({ readyCount, onDone }: { readyCount: number; onDone: () => void }) {
  const [count, setCount] = useState<number | null>(null);
  const [mode, setMode] = useState<PublishMode>("publish");
  const [excludeWeekends, setExcludeWeekends] = useState(false);
  const [batch, setBatch] = useState<PublishBatch | null>(null);
  const [schedule, setSchedule] = useState<ScheduleItem[] | null>(null);
  const [dailyLimit, setDailyLimit] = useState<{ remaining: number; reached: boolean } | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [enqueueing, setEnqueueing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [resolvingItemId, setResolvingItemId] = useState<number | null>(null);
  const [handoffs, setHandoffs] = useState<HandoffResponse | null>(null);
  const [handoffBusyId, setHandoffBusyId] = useState<number | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const notifiedTerminal = useRef<number | null>(null);

  const running = batch ? !TERMINAL_BATCH.has(batch.status) : false;
  const batchId = batch?.id;
  const batchStatus = batch?.status;

  // 인계 대기열은 보조 정보 — 실패해도 발행 UI를 막지 않는다.
  const loadHandoffs = useCallback(() => {
    fetch("/api/publish/handoffs", { cache: "no-store" })
      .then((response) => response.json())
      .then((data: HandoffResponse) => setHandoffs(data))
      .catch(() => {});
  }, []);

  useEffect(() => {
    fetch("/api/settings")
      .then((response) => response.json())
      .then((data: { dailyPublishCount: number; publishMode?: PublishMode; excludeWeekends?: boolean }) => {
        setCount(data.dailyPublishCount);
        setMode(data.publishMode === "draft" ? "draft" : "publish");
        setExcludeWeekends(Boolean(data.excludeWeekends));
      })
      .catch(() => {
        setCount(3);
        setExcludeWeekends(false);
      });
    fetch("/api/publish/batches/active")
      .then((response) => response.json())
      .then((data: { batch: PublishBatch | null }) => setBatch(data.batch))
      .catch(() => {});
    fetch("/api/publish/handoffs", { cache: "no-store" })
      .then((response) => response.json())
      .then((data: HandoffResponse) => setHandoffs(data))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!batchId || !batchStatus || TERMINAL_BATCH.has(batchStatus)) return;
    const controller = new AbortController();
    void poll({
      signal: controller.signal,
      intervalMs: 1000,
      request: (signal) => fetchJson<{ batch: PublishBatch }>(
        `/api/publish/batches/${batchId}`,
        { cache: "no-store", signal }
      ),
      onValue: (data) => setBatch(data.batch),
      shouldContinue: (data) => !TERMINAL_BATCH.has(data.batch.status),
      onError: (pollError) => {
        setError(pollError instanceof Error ? pollError.message : String(pollError));
      },
    });
    return () => controller.abort();
  }, [batchId, batchStatus]);

  useEffect(() => {
    if (!batch || !TERMINAL_BATCH.has(batch.status) || notifiedTerminal.current === batch.id) return;
    notifiedTerminal.current = batch.id;
    onDone();
    // 임시저장 모드 배치가 끝나면 사람이 발행할 대기열이 늘어난다.
    loadHandoffs();
  }, [batch, onDone, loadHandoffs]);

  async function changeCount(value: number) {
    setCount(value);
    setSchedule(null);
    await fetch("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dailyPublishCount: value }),
    }).catch(() => {});
  }

  async function changeMode(value: PublishMode) {
    setMode(value);
    setSchedule(null);
    setDailyLimit(null);
    await fetch("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publishMode: value }),
    }).catch(() => {});
  }

  async function changeExcludeWeekends(value: boolean) {
    setExcludeWeekends(value);
    setSchedule(null);
    await fetch("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ excludeWeekends: value }),
    }).catch(() => {});
  }

  async function previewSchedule() {
    if (running || previewLoading) return;
    setPreviewLoading(true);
    setError(null);
    try {
      const response = await fetch("/api/publish/plan");
      const data = (await response.json().catch(() => ({}))) as {
        schedule?: ScheduleItem[];
        error?: string;
        dailyLimitRemaining?: number;
        dailyLimitReached?: boolean;
      };
      if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
      setSchedule(data.schedule ?? []);
      setDailyLimit(
        typeof data.dailyLimitRemaining === "number"
          ? { remaining: data.dailyLimitRemaining, reached: Boolean(data.dailyLimitReached) }
          : null
      );
      setPreviewOpen(true);
    } catch (previewError) {
      setError(previewError instanceof Error ? previewError.message : String(previewError));
    } finally {
      setPreviewLoading(false);
    }
  }

  async function runPublish() {
    if (running || enqueueing || readyCount === 0) return;
    if (!(await confirmHealthBeforePublish())) return;
    setEnqueueing(true);
    setError(null);
    setSchedule(null);
    setPreviewOpen(false);
    try {
      const response = await fetch("/api/publish/run", { method: "POST" });
      const data = (await response.json().catch(() => ({}))) as { batch?: PublishBatch; error?: string };
      if (!response.ok || !data.batch) throw new Error(data.error ?? `HTTP ${response.status}`);
      notifiedTerminal.current = null;
      setBatch(data.batch);
    } catch (runError) {
      setError(runError instanceof Error ? runError.message : String(runError));
    } finally {
      setEnqueueing(false);
    }
  }

  async function cancelBatch() {
    if (!batch || !running || cancelling) return;
    if (!window.confirm("예약 발행 작업을 취소할까요? 이미 최종 발행 요청된 글은 결과 확인 상태로 보존됩니다.")) return;
    setCancelling(true);
    setError(null);
    try {
      const response = await fetch(`/api/publish/batches/${batch.id}/cancel`, { method: "POST" });
      const data = (await response.json().catch(() => ({}))) as { batch?: PublishBatch; error?: string };
      if (!response.ok || !data.batch) throw new Error(data.error ?? `HTTP ${response.status}`);
      setBatch(data.batch);
    } catch (cancelError) {
      setError(cancelError instanceof Error ? cancelError.message : String(cancelError));
    } finally {
      setCancelling(false);
    }
  }

  // 확인 필요 판정. 사유는 묻지 않고(사용자 요청) 어느 버튼을 눌렀는지만 기록한다 —
  // 서버가 note를 필수로 받으므로 버튼별 기본 문구를 넣는다.
  // '미등록 확인'은 글을 다시 발행대기로 되돌리는 비가역 판정이라 확인만 유지한다.
  async function resolveUncertain(item: PublishBatchItem, outcome: "confirmed_scheduled" | "confirmed_absent") {
    if (!batch || resolvingItemId !== null || !TERMINAL_BATCH.has(batch.status)) return;
    if (outcome === "confirmed_absent" && !window.confirm(
      `'${item.title}'이 티스토리 예약/임시저장 목록에 없음을 직접 확인했나요?\n\n미등록으로 확정하면 이 글은 다시 발행대기가 됩니다.`
    )) return;
    const note = outcome === "confirmed_scheduled"
      ? "화면에서 예약 확인"
      : "화면에서 미등록 확인";
    setResolvingItemId(item.id);
    setError(null);
    try {
      const response = await fetch(`/api/publish/items/${item.id}/resolution`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ outcome, note }),
      });
      const data = (await response.json().catch(() => ({}))) as { batch?: PublishBatch; error?: string };
      if (!response.ok || !data.batch) throw new Error(data.error ?? `HTTP ${response.status}`);
      setBatch(data.batch);
      onDone();
    } catch (resolveError) {
      setError(resolveError instanceof Error ? resolveError.message : String(resolveError));
    } finally {
      setResolvingItemId(null);
    }
  }

  // 사람이 티스토리 임시저장함에서 직접 발행(또는 폐기)한 결과를 앱에 반영한다.
  //
  // '발행 완료'는 묻지 않고 바로 처리한다(사용자 요청). 예약 시각은 앱이 계획한 값을
  // 서버가 그대로 쓰고(publish-handoff의 normalizeScheduledAt 폴백), URL은 예약글이라
  // 아직 없는 게 정상이며 RSS 검증이 제목 매칭으로 채운다. 즉 물어봐도 얻을 게 없다.
  // '폐기'는 티스토리 임시저장함에서 직접 삭제해야 하는 비가역 안내가 있어 확인만 유지한다.
  async function completeHandoff(item: HandoffItem, outcome: "published" | "discarded") {
    if (handoffBusyId !== null) return;
    if (outcome === "discarded" && !window.confirm(
      `'${item.title}'의 임시저장을 폐기 처리할까요?\n\n티스토리 임시저장함에서도 직접 삭제해야 합니다. 이 글은 다시 발행대기로 돌아가 다음 배치에 포함됩니다.`
    )) return;
    setHandoffBusyId(item.itemId);
    setError(null);
    try {
      const data = await fetchJson<HandoffResponse>(`/api/publish/handoffs/${item.itemId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ outcome }),
      });
      setHandoffs((prev) => ({ ...prev, total: data.total, items: data.items }));
      if (batchId) {
        await fetchJson<{ batch: PublishBatch }>(`/api/publish/batches/${batchId}`, { cache: "no-store" })
          .then((refreshed) => setBatch(refreshed.batch))
          .catch(() => {});
      }
      onDone();
    } catch (handoffError) {
      setError(handoffError instanceof Error ? handoffError.message : String(handoffError));
    } finally {
      setHandoffBusyId(null);
    }
  }

  // 대기열 전체를 발행 완료로 넘긴다. 티스토리에서 여러 건을 한 번에 발행하고 오는
  // 흐름이 기본이라(글당 1분씩 38번 클릭은 비현실적) 한 번에 처리할 길을 둔다.
  // 한 건이 실패해도 나머지는 계속 진행하고, 실패한 제목만 모아 보여준다.
  async function completeAllHandoffs() {
    if (!handoffs || handoffs.total === 0 || handoffBusyId !== null || bulkBusy) return;
    if (!window.confirm(
      `대기 중인 임시저장 ${handoffs.total}개를 모두 발행 완료로 처리할까요?\n\n티스토리에서 실제로 발행을 끝낸 글만 처리하세요. 예약 시각은 앱이 계획한 값으로 기록됩니다.`
    )) return;
    setBulkBusy(true);
    setError(null);
    const failures: string[] = [];
    try {
      for (const item of handoffs.items) {
        try {
          await fetchJson<HandoffResponse>(`/api/publish/handoffs/${item.itemId}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ outcome: "published" }),
          });
        } catch (itemError) {
          failures.push(`${item.title}: ${itemError instanceof Error ? itemError.message : String(itemError)}`);
        }
      }
      loadHandoffs();
      if (batchId) {
        await fetchJson<{ batch: PublishBatch }>(`/api/publish/batches/${batchId}`, { cache: "no-store" })
          .then((refreshed) => setBatch(refreshed.batch))
          .catch(() => {});
      }
      onDone();
      if (failures.length > 0) {
        setError(`${failures.length}개를 처리하지 못했습니다.\n${failures.slice(0, 5).join("\n")}`);
      }
    } finally {
      setBulkBusy(false);
    }
  }

  // 끝난 배치가 남긴 취소·확인 필요 표시를 화면에서 치운다(이력은 DB에 남는다).
  async function resetLeftovers() {
    if (resetting) return;
    setResetting(true);
    setError(null);
    try {
      const data = await fetchJson<{
        cancelledCleared: number;
        uncertainCleared: number;
        uncertainKept: number;
        batch: PublishBatch | null;
      }>("/api/publish/cleanup", { method: "POST" });
      setBatch(data.batch);
      notifiedTerminal.current = data.batch?.id ?? null;
      if (data.uncertainKept > 0) {
        setError(
          `확인 필요 ${data.uncertainKept}개는 티스토리에 등록됐는지 알 수 없어 남겨뒀습니다. ` +
          "예약 확인 / 미등록 확인으로 직접 판정하세요."
        );
      }
      onDone();
    } catch (resetError) {
      setError(resetError instanceof Error ? resetError.message : String(resetError));
    } finally {
      setResetting(false);
    }
  }

  async function confirmHealthBeforePublish(): Promise<boolean> {
    try {
      const response = await fetch("/api/health");
      if (!response.ok) return true;
      const health = (await response.json()) as HealthResponse;
      const watched = new Set(["bedrock", "azure-openai", "gsc", "tistory"]);
      const warnings = health.services.filter((service) => watched.has(service.id) && service.status !== "ok");
      if (warnings.length === 0) return true;
      return window.confirm(
        `실행 전 헬스 체크 주의가 있습니다.\n\n${warnings.map((service) => `- ${service.label}: ${service.detail}`).join("\n")}\n\n그래도 예약 발행을 실행할까요?`
      );
    } catch {
      return true;
    }
  }

  // 초기화 버튼은 치울 게 실제로 있을 때만 보여준다(끝난 배치의 취소·확인 필요 표시).
  const clearableLeftovers = Boolean(
    batch && TERMINAL_BATCH.has(batch.status) &&
    batch.items.some((item) => item.status === "cancelled" || item.status === "uncertain")
  );
  const visibleItems: Array<ScheduleItem | PublishBatchItem> = batch?.items ?? schedule ?? [];
  const doneCount = batch?.completed ?? 0;
  const total = batch?.total ?? schedule?.length ?? 0;
  const overallPct = batch && total > 0
    ? Math.round(batch.items.reduce((sum, item) => sum + (TERMINAL_ITEM.has(item.status) ? 100 : item.progress), 0) / total)
    : 0;

  return (
    <div className="rounded-lg border bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <CalendarClock className="h-4 w-4 text-zinc-500" />
          <h2 className="text-sm font-semibold">{mode === "draft" ? "임시저장 발행" : "예약 발행"}</h2>
          <span className="text-xs text-zinc-500">
            발행대기 {readyCount}개 · 07:00~21:00 균등 분할{excludeWeekends ? " · 주말 제외" : ""}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-zinc-500">방식</span>
            <div className="flex overflow-hidden rounded-md border border-zinc-300 dark:border-zinc-700">
              {([
                { value: "publish", label: "자동 발행" },
                { value: "draft", label: "임시저장" },
              ] as const).map((option) => (
                <button key={option.value} onClick={() => changeMode(option.value)} disabled={running}
                  title={option.value === "draft"
                    ? "글을 티스토리 임시저장함까지만 넣습니다. 예약 시각 지정과 발행 클릭(캡차)은 사람이 직접 합니다."
                    : "예약 발행까지 자동으로 끝냅니다. 계정에 캡차 플래그가 걸려 있으면 최종 발행에서 막힙니다."}
                  className={`px-2.5 py-1 text-xs font-medium transition disabled:opacity-50 ${mode === option.value ? "bg-emerald-600 text-white" : "bg-white text-zinc-600 hover:bg-zinc-50 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"}`}>
                  {option.label}
                </button>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-zinc-500">하루</span>
            <div className="flex overflow-hidden rounded-md border border-zinc-300 dark:border-zinc-700">
              {[1, 2, 3, 4, 5].map((value) => (
                <button key={value} onClick={() => changeCount(value)} disabled={running}
                  className={`px-2.5 py-1 text-xs font-medium transition disabled:opacity-50 ${count === value ? "bg-emerald-600 text-white" : "bg-white text-zinc-600 hover:bg-zinc-50 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"}`}>
                  {value}
                </button>
              ))}
            </div>
            <span className="text-xs text-zinc-500">개</span>
          </div>
          <label className="inline-flex items-center gap-1.5 text-xs text-zinc-600 dark:text-zinc-300">
            <input type="checkbox" checked={excludeWeekends} disabled={running}
              onChange={(event) => changeExcludeWeekends(event.target.checked)}
              className="h-3.5 w-3.5 rounded border-zinc-300" />
            주말 제외
          </label>
          <button onClick={previewSchedule} disabled={running || previewLoading || readyCount === 0}
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-300 px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800">
            {previewLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eye className="h-3.5 w-3.5" />}
            스케줄 미리보기
          </button>
          {clearableLeftovers && (
            <button onClick={resetLeftovers} disabled={resetting} title="끝난 배치가 남긴 취소·확인 필요 표시를 화면에서 치웁니다. 이력은 그대로 남습니다."
              className="inline-flex items-center gap-1.5 rounded-md border border-zinc-300 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800">
              {resetting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eraser className="h-3.5 w-3.5" />}
              초기화
            </button>
          )}
          {running ? (
            <button onClick={cancelBatch} disabled={cancelling || batch?.cancelRequested}
              className="inline-flex items-center gap-1.5 rounded-md border border-amber-300 px-3 py-1.5 text-xs font-medium text-amber-700 hover:bg-amber-50 disabled:opacity-50 dark:border-amber-900 dark:text-amber-300 dark:hover:bg-amber-950">
              {cancelling ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Square className="h-3.5 w-3.5" />}
              {batch?.cancelRequested ? "취소 처리 중" : "작업 취소"}
            </button>
          ) : (
            <button onClick={runPublish} disabled={enqueueing || readyCount === 0}
              className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50">
              {enqueueing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Rocket className="h-3.5 w-3.5" />}
              {enqueueing ? "작업 등록 중..." : mode === "draft" ? "임시저장 실행" : "예약 발행 실행"}
            </button>
          )}
        </div>
      </div>

      {mode === "draft" && (
        <div className="mt-3 rounded-md border border-blue-200 bg-blue-50 p-2 text-[11px] text-blue-900 dark:border-blue-900 dark:bg-blue-950/50 dark:text-blue-200">
          임시저장 모드 — 자동화가 이미지·제목·카테고리·태그·본문까지 만들어 티스토리 임시저장함에 넣습니다.
          예약 시각 지정과 발행 클릭(캡차 1회)은 아래 대기열에서 직접 하세요. 글당 약 1분.
        </div>
      )}
      {error && <div className="mt-3 rounded-md border border-red-200 bg-red-50 p-2 text-[11px] text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">{error}</div>}
      {batch?.error && TERMINAL_BATCH.has(batch.status) && <div className="mt-3 rounded-md border border-amber-200 bg-amber-50 p-2 text-[11px] text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">{batch.error}</div>}
      {batch && (batch.unresolved > 0 || batch.resolvedScheduled > 0 || batch.resolvedAbsent > 0) && (
        <div className="mt-3 text-[11px] text-zinc-500">
          확인 필요 {batch.unresolved}개 · 수동 예약 확인 {batch.resolvedScheduled}개 · 수동 미등록 확인 {batch.resolvedAbsent}개
        </div>
      )}

      {batch && total > 0 && (
        <div className="mt-3">
          <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-500">
            <span>전체 진행 {doneCount}/{total}</span>
            <span className="tabular-nums">{overallPct}%</span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-700">
            <div className="h-full rounded-full bg-emerald-500 transition-all duration-300" style={{ width: `${overallPct}%` }} />
          </div>
        </div>
      )}

      {visibleItems.length > 0 && (
        <div className="mt-3 space-y-1">
          {!batch && previewOpen && (
            <div className="mb-2 flex items-center justify-between text-[11px] text-zinc-500">
              <span>Dry-run {visibleItems.length}개 · 품질/썸네일/HTML/태그/카테고리 점검 포함</span>
              <button onClick={() => setPreviewOpen(false)} className="hover:underline">접기</button>
            </div>
          )}
          {!batch && previewOpen && dailyLimit?.reached && (
            <div className="mb-2 rounded-md bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
              {mode === "draft"
                ? `티스토리 임시저장함 상한(100개)으로 이번에는 ${dailyLimit.remaining}개까지만 저장됩니다. 대기열을 먼저 비우세요.`
                : `티스토리 하루 발행 한도로 오늘은 ${dailyLimit.remaining}개까지만 등록됩니다. 나머지는 자정 이후 다시 실행하세요.`}
            </div>
          )}
          {(batch || previewOpen ? visibleItems : []).map((item) => {
            const persisted = "status" in item ? item as PublishBatchItem : null;
            const active = persisted?.status === "running" || persisted?.status === "submitting";
            return (
              <div key={item.draftId} className={`rounded-md px-2.5 py-1.5 text-xs ${active ? "bg-emerald-50 ring-1 ring-emerald-300 dark:bg-emerald-950/40 dark:ring-emerald-800" : "bg-zinc-50 dark:bg-zinc-800"}`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 flex-1 truncate text-zinc-700 dark:text-zinc-300">{item.title}</span>
                  <span className="shrink-0 tabular-nums text-zinc-500">{fmt(item.scheduledAt)}</span>
                  <span className="w-24 shrink-0 text-right">{persisted ? <ItemStatus item={persisted} /> : <span className="text-zinc-400">-</span>}</span>
                </div>
                {!batch && previewOpen && <DryRunChecks item={item} />}
                {persisted && persisted.status !== "pending" && (
                  <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-700">
                    <div className={`h-full rounded-full transition-all duration-300 ${persisted.status === "failed" || persisted.status === "uncertain" ? "bg-red-500" : "bg-emerald-500"}`}
                      style={{ width: `${TERMINAL_ITEM.has(persisted.status) ? 100 : persisted.progress}%` }} />
                  </div>
                )}
                {persisted?.status === "uncertain" && persisted.resolutionOutcome === null && (
                  <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-amber-200 pt-2 dark:border-amber-900">
                    <span className="mr-auto text-[11px] text-amber-700 dark:text-amber-300">
                      티스토리 관리자에서 제목과 예약 시각을 직접 확인하세요.
                    </span>
                    {!batch || !TERMINAL_BATCH.has(batch.status) ? (
                      <span className="text-[11px] text-zinc-500">작업 종료 대기</span>
                    ) : (
                      <>
                        <button onClick={() => resolveUncertain(persisted, "confirmed_scheduled")}
                          disabled={resolvingItemId !== null}
                          className="rounded-md bg-emerald-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50">
                          {resolvingItemId === persisted.id ? "처리 중" : "예약 확인"}
                        </button>
                        <button onClick={() => resolveUncertain(persisted, "confirmed_absent")}
                          disabled={resolvingItemId !== null}
                          className="rounded-md border border-amber-400 px-2 py-1 text-[11px] font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50 dark:text-amber-200 dark:hover:bg-amber-950">
                          미등록 확인
                        </button>
                        <a href="/ops" className="text-[11px] text-blue-600 hover:underline">Ops에서 확인</a>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {handoffs && handoffs.total > 0 && (
        <div className="mt-4 rounded-md border border-blue-200 bg-blue-50/60 p-3 dark:border-blue-900 dark:bg-blue-950/30">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Inbox className="h-4 w-4 text-blue-600 dark:text-blue-300" />
              <h3 className="text-xs font-semibold text-blue-900 dark:text-blue-100">
                사람이 발행할 임시저장 {handoffs.total}개
              </h3>
              {handoffs.draftBoxLimit && (
                <span className="text-[11px] text-blue-700/70 dark:text-blue-300/70">
                  / 임시저장함 최대 {handoffs.draftBoxLimit}개
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              {handoffs.editorUrl && (
                <a href={handoffs.editorUrl} target="_blank" rel="noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-700 hover:underline dark:text-blue-300">
                  <ExternalLink className="h-3 w-3" />
                  티스토리 에디터 열기
                </a>
              )}
              <button onClick={completeAllHandoffs} disabled={bulkBusy || handoffBusyId !== null}
                title="티스토리에서 이미 발행을 끝낸 경우, 대기열 전체를 한 번에 완료 처리합니다."
                className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50">
                {bulkBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <CheckCheck className="h-3 w-3" />}
                {bulkBusy ? "처리 중" : "모두 발행 완료"}
              </button>
            </div>
          </div>
          <p className="mt-1.5 text-[11px] text-blue-800/80 dark:text-blue-200/80">
            에디터 하단 임시저장 개수 버튼 → 글 선택 → 예약 시각 지정 → 발행(캡차 1회). 끝난 글은 아래에서 발행 완료를 누르세요.
          </p>
          <div className="mt-2 space-y-1">
            {handoffs.items.map((item) => (
              <div key={item.itemId} className="rounded-md bg-white px-2.5 py-1.5 text-xs dark:bg-zinc-900">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-zinc-700 dark:text-zinc-300">{item.title}</span>
                  <span className="shrink-0 tabular-nums text-zinc-500" title="앱이 계획한 예약 시각 — 티스토리에 직접 입력하세요">
                    {toLocalInput(item.plannedAt)}
                  </span>
                  <button onClick={() => completeHandoff(item, "published")} disabled={handoffBusyId !== null || bulkBusy}
                    className="shrink-0 rounded-md bg-emerald-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50">
                    {handoffBusyId === item.itemId ? "처리 중" : "발행 완료"}
                  </button>
                  <button onClick={() => completeHandoff(item, "discarded")} disabled={handoffBusyId !== null || bulkBusy}
                    className="shrink-0 rounded-md border border-zinc-300 px-2 py-1 text-[11px] font-medium text-zinc-600 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800">
                    폐기
                  </button>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-zinc-500">
                  <span>{item.category}</span>
                  {item.draftSequence !== null && <span>임시저장 #{item.draftSequence}</span>}
                  {item.savedAt && <span>저장 {fmt(item.savedAt)}</span>}
                  {item.tags.length > 0 && <span className="truncate">{item.tags.join(", ")}</span>}
                  <a href={`/edit/${item.draftId}`} className="text-blue-600 hover:underline dark:text-blue-400">본문 보기</a>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function ItemStatus({ item }: { item: PublishBatchItem }) {
  if (item.status === "scheduled" && item.mode === "draft") {
    return item.handoffAt === null
      ? <span className="font-medium text-blue-600 dark:text-blue-400">발행 대기</span>
      : <span className="font-medium text-emerald-600 dark:text-emerald-400">인계 완료</span>;
  }
  if (item.status === "scheduled") return <span className="font-medium text-emerald-600 dark:text-emerald-400">예약됨</span>;
  if (item.status === "failed") return <span className="font-medium text-red-600 dark:text-red-400" title={item.error ?? undefined}>실패</span>;
  if (item.status === "uncertain") return <span className="font-medium text-amber-600 dark:text-amber-400" title={item.error ?? undefined}>확인 필요</span>;
  if (item.status === "cancelled") return <span className="text-zinc-400">취소됨</span>;
  if (item.status === "running" || item.status === "submitting") return <span className="text-emerald-600 dark:text-emerald-400">{item.step ?? "처리 중"}</span>;
  return <span className="text-zinc-400">대기</span>;
}

function DryRunChecks({ item }: { item: ScheduleItem }) {
  const checks = item.checks ?? [];
  const visible = checks.filter((check) => check.level !== "ok").slice(0, 5);
  if (checks.length === 0) return null;
  if (visible.length === 0) return <div className="mt-1 text-[11px] text-emerald-600 dark:text-emerald-400">품질/썸네일/HTML/태그/카테고리 체크 통과</div>;
  return (
    <div className="mt-1 flex flex-wrap gap-1.5">
      {visible.map((check) => (
        <span key={`${check.area}-${check.label}`} className={check.level === "block" ? "rounded-full bg-red-100 px-2 py-0.5 text-[11px] text-red-700 dark:bg-red-950 dark:text-red-200" : "rounded-full bg-amber-100 px-2 py-0.5 text-[11px] text-amber-700 dark:bg-amber-950 dark:text-amber-200"}>
          {check.label} {check.detail}
        </span>
      ))}
    </div>
  );
}
