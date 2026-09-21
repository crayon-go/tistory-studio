"use client";

import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { CATEGORY_OPTIONS, categoryUiStyle, subCategory } from "@/lib/categories";
import { HealthIndicator } from "@/components/HealthIndicator";
import { TistorySessionControl } from "@/components/TistorySessionControl";
import { TopicCard } from "@/components/TopicCard";
import { PublishBar } from "@/components/PublishBar";
import { StudioCommandCenter } from "@/components/StudioCommandCenter";
import type { TopicRow, CreatingState } from "@/lib/topic-types";
import type { DraftJobView } from "@/lib/draft-jobs";
import type { HealthResponse } from "@/lib/ops-types";
import type { TopicSuggestJobView } from "@/lib/topic-suggest-jobs";
import {
  cancelTopicSuggestJob,
  enqueueTopicSuggest,
  fetchJson,
  listDraftJobs,
  listTopicSuggestJobs,
  poll,
  retryTopicSuggestJob,
} from "@/lib/client-api";
import { topicPriority } from "@/lib/content-analysis";
import {
  BarChart3,
  ChevronDown,
  ChevronRight,
  RefreshCw,
  Activity,
  Wand2,
  Tags,
  Sparkles,
  Send,
} from "lucide-react";

type Status = TopicRow["status"];

interface DraftWaiter {
  promise: Promise<DraftJobView>;
  resolve: (job: DraftJobView) => void;
  reject: (error: unknown) => void;
}

// '대기' 상태에 후보(queued) + 진행 중(drafting) + 검수 대기(review)를 통합 표시.
// 한 번에 한 글씩 운영하므로 별도 컬럼 분리는 불필요.
type Section = "candidates" | "ready" | "scheduled" | "published";

const SECTIONS: { key: Section; title: string; defaultExpanded: boolean }[] = [
  { key: "ready", title: "🚀 발행대기", defaultExpanded: true },
  { key: "scheduled", title: "🗓 예약 발행", defaultExpanded: true },
  { key: "candidates", title: "📋 발행 후보", defaultExpanded: true },
  { key: "published", title: "✅ 발행 완료", defaultExpanded: false },
];

const ACTIVE_STATUSES = new Set<Status>([
  "queued",
  "drafting",
  "thumbnailing",
  "review",
]);

// 삭제 허용 단계 — 티스토리에 아직 아무것도 올라가지 않은 로컬 상태.
// 서버 판정은 /api/topics/[id] DELETE와 동일하게 유지한다.
const DELETABLE_STATUSES = new Set<Status>(["queued", "review", "ready"]);

function deletableStatus(status: Status): boolean {
  return DELETABLE_STATUSES.has(status);
}

// 삭제를 막아야 하는 이유. null이면 삭제 가능.
function deleteBlockedReason(topic: TopicRow): string | undefined {
  if (topic.publish_in_flight) return "발행 작업이 진행 중이라 삭제할 수 없습니다.";
  if (topic.has_live_post) return "티스토리에 남아 있는 글이 있습니다. 예약 취소를 먼저 처리하세요.";
  return undefined;
}

function sectionOf(status: Status): Section | null {
  if (status === "ready") return "ready";
  if (status === "scheduled") return "scheduled";
  if (status === "published") return "published";
  if (ACTIVE_STATUSES.has(status)) return "candidates";
  return null; // archived
}

const COLLAPSE_KEY = "studio.collapsedGroups";
const NEW_IDS_KEY = "studio.newTopicIds";
const SUGGEST_JOB_KEY = "studio.topicSuggestJobId";

// localStorage·sessionStorage에서 초기 상태 lazy load.
// useState initializer로 사용하면 effect 안 setState ❌.
function loadCollapsed(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = localStorage.getItem(COLLAPSE_KEY);
    return raw ? new Set(JSON.parse(raw) as string[]) : new Set();
  } catch {
    return new Set();
  }
}

function loadNewIds(): Set<number> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = sessionStorage.getItem(NEW_IDS_KEY);
    return raw ? new Set(JSON.parse(raw) as number[]) : new Set();
  } catch {
    return new Set();
  }
}

// 목표를 다 못 채워도 추천은 성공으로 커밋된다 — 부족분은 감추지 말고 원인까지 보여준다.
function describeSuggestionOutcome(result: TopicSuggestJobView["result"]): string {
  if (!result) return "추천이 완료되었습니다.";
  const base = `${result.added}개 추가, 중복 ${result.skipped_duplicates}개 제외`;
  if (!result.shortfall) return base;
  const categories = (result.shortfall_categories ?? [])
    .map((row) => `${row.category.split("/").pop()} ${row.selected}/${row.target}`)
    .join(", ");
  return (
    `${base} · 목표보다 ${result.shortfall}개 부족` +
    (categories ? ` (${categories})` : "") +
    (result.shortfall_reasons ? ` — ${result.shortfall_reasons}` : "")
  );
}

export default function Home() {
  const [topics, setTopics] = useState<TopicRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [pageError, setPageError] = useState<string | null>(null);
  const lifecycleRef = useRef<AbortController | null>(null);
  // 동시에 여러 토픽 생성 가능 — topicId → 진행 상태 Map.
  const [creatingMap, setCreatingMap] = useState<Map<number, CreatingState>>(
    new Map()
  );
  const creatingMapRef = useRef<Map<number, CreatingState>>(new Map());
  const draftWaitersRef = useRef<Map<number, DraftWaiter>>(new Map());
  const draftPollRef = useRef<AbortController | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(loadCollapsed);
  const [suggestJob, setSuggestJob] = useState<TopicSuggestJobView | null>(null);
  const suggestJobRef = useRef<TopicSuggestJobView | null>(null);
  const suggestPollRef = useRef<AbortController | null>(null);
  const handledSuggestJobsRef = useRef<Set<number>>(new Set());
  const [suggestError, setSuggestError] = useState<string | null>(null);
  const [newIds, setNewIds] = useState<Set<number>>(loadNewIds);
  const newIdsRef = useRef<Set<number>>(loadNewIds());
  // 발행 후보(queued) 다중 선택 — 일괄 초안 생성용
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [bulkRunning, setBulkRunning] = useState(false);
  // 검수(review) 다중 선택 — 일괄 발행대기 전환용
  const [selectedReviewIds, setSelectedReviewIds] = useState<Set<number>>(new Set());
  const [bulkReadying, setBulkReadying] = useState(false);
  const suggestionActive = suggestJob?.status === "pending" || suggestJob?.status === "running";
  const suggesting = suggestionActive ? suggestJob.payload.category ?? "*" : null;

  function toggleSelect(topicId: number) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(topicId)) next.delete(topicId);
      else next.add(topicId);
      return next;
    });
  }

  function toggleReviewSelect(topicId: number) {
    setSelectedReviewIds((prev) => {
      const next = new Set(prev);
      if (next.has(topicId)) next.delete(topicId);
      else next.add(topicId);
      return next;
    });
  }

  function updateCreating(
    topicId: number,
    updater: (prev: CreatingState | undefined) => CreatingState | null
  ) {
    setCreatingMap((prev) => {
      const next = new Map(prev);
      const result = updater(next.get(topicId));
      if (result === null) next.delete(topicId);
      else next.set(topicId, result);
      creatingMapRef.current = next;
      return next;
    });
  }

  function saveCollapsed(set: Set<string>) {
    try {
      localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...set]));
    } catch {
      // ignore
    }
  }

  function initializePublishedCollapse(rows: TopicRow[]) {
    if (rows.length === 0) return;
    const initialized = sessionStorage.getItem("studio.collapseInit");
    if (initialized) return;
    setCollapsed((prev) => {
      const next = new Set(prev);
      const publishedGroups = collectGroupKeys(rows, "published", "published");
      publishedGroups.forEach((k) => next.add(k));
      saveCollapsed(next);
      return next;
    });
    sessionStorage.setItem("studio.collapseInit", "1");
  }

  function applyFetchedTopics(rows: TopicRow[]) {
    setTopics(rows);
    initializePublishedCollapse(rows);
    setLoading(false);
  }

  async function fetchTopics() {
    const signal = lifecycleRef.current?.signal;
    if (signal?.aborted) return;
    try {
      const rows = await fetchJson<TopicRow[]>("/api/topics", { signal });
      if (!signal?.aborted) applyFetchedTopics(rows);
    } catch (error) {
      if (!signal?.aborted) setPageError(`목록 조회 실패: ${String(error)}`);
    }
  }
  const refreshTopicsRef = useRef(fetchTopics);

  function ensureDraftPolling() {
    if (draftPollRef.current || lifecycleRef.current?.signal.aborted) return;
    const controller = new AbortController();
    draftPollRef.current = controller;

    void poll({
      signal: controller.signal,
      intervalMs: 1500,
      request: (signal) => {
        const ids = new Set<number>(draftWaitersRef.current.keys());
        for (const state of creatingMapRef.current.values()) ids.add(state.jobId);
        return listDraftJobs([...ids], signal);
      },
      onValue: async (data) => {
        const previous = creatingMapRef.current;
        const next = new Map<number, CreatingState>();
        const returnedIds = new Set<number>();
        let terminal = false;

        for (const job of data.jobs) {
          returnedIds.add(job.id);
          const prior = previous.get(job.payload.topicId);
          if (job.status === "pending" || job.status === "running") {
            next.set(job.payload.topicId, creatingStateFromJob(job, prior));
            continue;
          }
          const waiter = draftWaitersRef.current.get(job.id);
          if (waiter) {
            draftWaitersRef.current.delete(job.id);
            waiter.resolve(job);
          }
          if (prior?.jobId === job.id || waiter) terminal = true;
        }

        for (const state of previous.values()) {
          if (!returnedIds.has(state.jobId)) next.set(state.topicId, state);
        }
        creatingMapRef.current = next;
        setCreatingMap(next);
        if (terminal) await refreshTopicsRef.current();
      },
      shouldContinue: () =>
        creatingMapRef.current.size > 0 || draftWaitersRef.current.size > 0,
      onError: (error) => {
        setPageError(`생성 상태 확인 실패 (재시도 중): ${String(error)}`);
      },
    }).finally(() => {
      if (draftPollRef.current !== controller) return;
      draftPollRef.current = null;
      if (
        !controller.signal.aborted &&
        (creatingMapRef.current.size > 0 || draftWaitersRef.current.size > 0)
      ) {
        ensureDraftPolling();
      }
    });
  }

  function waitForDraftJob(jobId: number): Promise<DraftJobView> {
    if (lifecycleRef.current?.signal.aborted) return Promise.reject(new DOMException("Page unmounted", "AbortError"));
    const existing = draftWaitersRef.current.get(jobId);
    if (existing) return existing.promise;
    let resolve!: (job: DraftJobView) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<DraftJobView>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    draftWaitersRef.current.set(jobId, { promise, resolve, reject });
    ensureDraftPolling();
    return promise;
  }
  const hydrateDraftJobs = useEffectEvent(ensureDraftPolling);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    lifecycleRef.current = controller;
    fetchJson<TopicRow[]>("/api/topics", { signal: controller.signal })
      .then((rows: TopicRow[]) => {
        if (cancelled) return;
        setTopics(rows);
        if (rows.length > 0 && !sessionStorage.getItem("studio.collapseInit")) {
          setCollapsed((prev) => {
            const next = new Set(prev);
            const publishedGroups = collectGroupKeys(rows, "published", "published");
            publishedGroups.forEach((k) => next.add(k));
            try {
              localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...next]));
            } catch {
              // ignore
            }
            return next;
          });
          sessionStorage.setItem("studio.collapseInit", "1");
        }
        setLoading(false);
      })
      .catch((error) => {
        if (!cancelled) {
          setLoading(false);
          setPageError(`목록 조회 실패: ${String(error)}`);
        }
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, []);

  useEffect(() => {
    const waiters = draftWaitersRef.current;
    hydrateDraftJobs();
    return () => {
      draftPollRef.current?.abort();
      draftPollRef.current = null;
      const error = new DOMException("Page unmounted", "AbortError");
      for (const waiter of waiters.values()) waiter.reject(error);
      waiters.clear();
    };
  }, []);

  function saveNewIds(set: Set<number>) {
    newIdsRef.current = set;
    try {
      sessionStorage.setItem(NEW_IDS_KEY, JSON.stringify([...set]));
    } catch {
      // ignore
    }
  }

  function markIdsAsNew(ids: number[]) {
    if (ids.length === 0) return;
    const next = new Set([...newIdsRef.current, ...ids]);
    setNewIds(next);
    saveNewIds(next);
  }

  function clearNewMark(topicId: number) {
    if (!newIdsRef.current.has(topicId)) return;
    const next = new Set(newIdsRef.current);
    next.delete(topicId);
    setNewIds(next);
    saveNewIds(next);
  }

  function saveSuggestJobId(id: number | null) {
    try {
      if (id === null) sessionStorage.removeItem(SUGGEST_JOB_KEY);
      else sessionStorage.setItem(SUGGEST_JOB_KEY, String(id));
    } catch {
      // ignore
    }
  }

  function updateSuggestJob(job: TopicSuggestJobView | null) {
    suggestJobRef.current = job;
    setSuggestJob(job);
  }

  async function applySuggestJob(job: TopicSuggestJobView) {
    if (lifecycleRef.current?.signal.aborted) return;
    updateSuggestJob(job);
    if (job.status === "pending" || job.status === "running") {
      saveSuggestJobId(job.id);
      return;
    }
    if (job.status === "succeeded") {
      if (!handledSuggestJobsRef.current.has(job.id)) {
        handledSuggestJobsRef.current.add(job.id);
        if (job.result?.ids.length) markIdsAsNew(job.result.ids);
        await refreshTopicsRef.current();
      }
      saveSuggestJobId(null);
      return;
    }
    saveSuggestJobId(job.id);
    setSuggestError(
      job.error ?? (job.status === "cancelled" ? "추천이 취소되었습니다." : "추천 작업이 실패했습니다.")
    );
  }

  function ensureSuggestPolling(initialJobId?: number) {
    if (suggestPollRef.current || lifecycleRef.current?.signal.aborted) return;
    const controller = new AbortController();
    suggestPollRef.current = controller;
    void poll({
      signal: controller.signal,
      intervalMs: 1500,
      request: (signal) => {
        const id = suggestJobRef.current?.id ?? initialJobId;
        return listTopicSuggestJobs(id ? [id] : [], signal);
      },
      onValue: async ({ jobs }) => {
        const currentId = suggestJobRef.current?.id ?? initialJobId;
        const job = jobs.find((item) => item.id === currentId) ?? jobs[0];
        if (job) await applySuggestJob(job);
      },
      shouldContinue: () => {
        const current = suggestJobRef.current;
        return current?.status === "pending" || current?.status === "running";
      },
      onError: (error) => {
        setSuggestError(error instanceof Error ? error.message : String(error));
      },
    }).finally(() => {
      if (suggestPollRef.current === controller) suggestPollRef.current = null;
    });
  }

  const hydrateSuggestJob = useEffectEvent(async (signal: AbortSignal) => {
    let storedId: number | null = null;
    try {
      const raw = sessionStorage.getItem(SUGGEST_JOB_KEY);
      const parsed = raw ? Number(raw) : NaN;
      if (Number.isInteger(parsed) && parsed > 0) storedId = parsed;
    } catch {
      // ignore
    }
    try {
      const { jobs } = await listTopicSuggestJobs(storedId ? [storedId] : [], signal);
      if (signal.aborted) return;
      const job = jobs.find((item) => item.id === storedId) ?? jobs[0];
      if (!job) return;
      await applySuggestJob(job);
      if (job.status === "pending" || job.status === "running") ensureSuggestPolling(job.id);
    } catch (error) {
      if (!signal.aborted) setSuggestError(error instanceof Error ? error.message : String(error));
    }
  });

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => void hydrateSuggestJob(controller.signal), 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      suggestPollRef.current?.abort();
      suggestPollRef.current = null;
    };
  }, []);

  function toggleGroup(key: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      saveCollapsed(next);
      return next;
    });
  }

  async function suggestTopics(category: string | null) {
    if (suggestionActive) return;
    setSuggestError(null);
    try {
      const queued = await enqueueTopicSuggest(category);
      saveSuggestJobId(queued.jobId);
      const { jobs } = await listTopicSuggestJobs([queued.jobId]);
      const job = jobs.find((item) => item.id === queued.jobId);
      if (!job) throw new Error("등록된 추천 작업을 찾을 수 없습니다.");
      await applySuggestJob(job);
      ensureSuggestPolling(job.id);
    } catch (err) {
      setSuggestError(err instanceof Error ? err.message : String(err));
    }
  }

  async function cancelSuggestion() {
    if (!suggestJob || !suggestionActive || suggestJob.cancelRequested) return;
    setSuggestError(null);
    try {
      const response = await cancelTopicSuggestJob(suggestJob.id);
      await applySuggestJob(response.job);
      if (response.cancellation === "requested") ensureSuggestPolling(suggestJob.id);
    } catch (error) {
      setSuggestError(error instanceof Error ? error.message : String(error));
    }
  }

  async function retrySuggestion() {
    if (!suggestJob || !["failed", "cancelled"].includes(suggestJob.status)) return;
    setSuggestError(null);
    try {
      const retried = await retryTopicSuggestJob(suggestJob.id);
      saveSuggestJobId(retried.jobId);
      const { jobs } = await listTopicSuggestJobs([retried.jobId]);
      const job = jobs.find((item) => item.id === retried.jobId);
      if (!job) throw new Error("재시도 작업을 찾을 수 없습니다.");
      await applySuggestJob(job);
      ensureSuggestPolling(job.id);
    } catch (error) {
      setSuggestError(error instanceof Error ? error.message : String(error));
    }
  }

  function dismissSuggestion() {
    if (suggestionActive) return;
    updateSuggestJob(null);
    saveSuggestJobId(null);
    setSuggestError(null);
  }

  async function deleteTopic(topicId: number) {
    if (!confirm("이 주제와 로컬 초안·이미지를 삭제할까요? 이 작업은 되돌릴 수 없습니다.")) return;
    const deletedTopic = topics.find((topic) => topic.id === topicId);
    const deletedIndex = topics.findIndex((topic) => topic.id === topicId);
    if (!deletedTopic) return;
    setTopics((prev) => prev.filter((t) => t.id !== topicId));
    try {
      const res = await fetch(`/api/topics/${topicId}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message ?? data.error ?? `HTTP ${res.status}`);
      clearNewMark(topicId);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(topicId);
        return next;
      });
      setSelectedReviewIds((prev) => {
        const next = new Set(prev);
        next.delete(topicId);
        return next;
      });
    } catch (err) {
      setTopics((current) => {
        if (current.some((topic) => topic.id === topicId)) return current;
        const next = [...current];
        next.splice(Math.max(0, deletedIndex), 0, deletedTopic);
        return next;
      });
      alert(`삭제 실패: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 티스토리 예약글 삭제를 확인한 뒤 앱 예약 상태를 발행대기로 되돌림.
  async function revertSchedule(topicId: number, draftId: number | null) {
    if (!draftId) return;
    if (!confirm("먼저 티스토리 관리자에서 실제 예약글을 삭제해야 합니다. 이미 삭제했고, 앱 예약 상태를 발행대기로 되돌릴까요?")) return;
    const note = prompt("티스토리 예약글 삭제 확인 메모를 입력하세요.");
    if (!note?.trim()) return;
    try {
      const res = await fetch(`/api/publish/unschedule/${draftId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ remoteDeletionConfirmed: true, note: note.trim() }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      await fetchTopics();
      alert("원격 삭제 확인을 기록하고 발행대기로 되돌렸습니다.");
    } catch (err) {
      alert(`되돌리기 실패: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function cancelGeneration(topicId: number) {
    const state = creatingMap.get(topicId);
    if (!state || state.cancelRequested) return;
    updateCreating(topicId, (prev) => prev ? { ...prev, cancelRequested: true } : null);
    try {
      const res = await fetch(`/api/draft/jobs/${state.jobId}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
    } catch (error) {
      updateCreating(topicId, (prev) => prev ? { ...prev, cancelRequested: false } : null);
      alert(`취소 실패: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function generateDraft(topicId: number, skipHealthCheck = false) {
    if (creatingMap.has(topicId)) return;
    if (!skipHealthCheck && !(await confirmHealthBeforeDraft())) return;
    clearNewMark(topicId);

    const now0 = nowMs();
    setTopics((prev) =>
      prev.map((t) => (t.id === topicId ? { ...t, status: "drafting" } : t))
    );

    try {
      const res = await fetch(`/api/draft/${topicId}`, { method: "POST" });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error ?? `HTTP ${res.status}`);
      }
      const { jobId } = (await res.json()) as { jobId: number };
      const initial: CreatingState = {
        topicId,
        jobId,
        draftId: null,
        status: "pending",
        cancelRequested: false,
        startedAt: now0,
        phase: "drafting",
        outputTokens: 0,
        outputChars: 0,
        estimatedTotal: 5000,
        lastTokenAt: now0,
        thumbsDone: 0,
        thumbsFailed: 0,
        thumbsTotal: 1,
      };
      updateCreating(topicId, () => initial);
      const terminal = await waitForDraftJob(jobId);
      if (terminal.status === "failed") {
        throw new Error(terminal.error ?? "알 수 없는 오류");
      }
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return;
      alert(`초안 생성 실패: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      updateCreating(topicId, () => null);
      await fetchTopics();
    }
  }

  async function confirmHealthBeforeDraft(): Promise<boolean> {
    try {
      const res = await fetch("/api/health");
      if (!res.ok) return true;
      const health = (await res.json()) as HealthResponse;
      const watched = new Set(["bedrock", "azure-openai", "gsc", "tistory"]);
      const warnings = health.services.filter((service) => watched.has(service.id) && service.status !== "ok");
      if (warnings.length === 0) return true;
      return window.confirm(
        `초안 생성 전 헬스 체크 주의가 있습니다.\n\n${warnings.map((service) => `- ${service.label}: ${service.detail}`).join("\n")}\n\n그래도 초안 생성을 진행할까요?`
      );
    } catch {
      return true;
    }
  }

  // 선택한 발행 후보들을 동시 2개씩 초안 생성 (간단한 동시성 풀).
  async function generateSelected() {
    if (bulkRunning) return;
    // 선택된 것 중 실제 queued 상태이고 아직 생성 중이 아닌 것만
    const queuedSel = topics.filter(
      (t) => selectedIds.has(t.id) && t.status === "queued" && !t.is_stale && !creatingMap.has(t.id)
    );
    if (queuedSel.length === 0) return;

    setBulkRunning(true);
    if (!(await confirmHealthBeforeDraft())) {
      setBulkRunning(false);
      return;
    }
    const ids = queuedSel.map((t) => t.id);
    setSelectedIds(new Set()); // 선택 해제 — 진행 상태는 카드에서 표시됨

    const CONCURRENCY = 2;
    let cursor = 0;
    async function worker() {
      while (cursor < ids.length) {
        const id = ids[cursor++];
        await generateDraft(id, true); // 완료(썸네일까지)될 때까지 대기 후 다음 것
      }
    }
    try {
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, ids.length) }, () => worker())
      );
    } finally {
      setBulkRunning(false);
    }
  }

  // 선택한 검수(review) 글들을 일괄 발행대기(ready)로 전환.
  async function readySelected() {
    if (bulkReadying) return;
    const reviewSel = topics.filter(
      (t) => selectedReviewIds.has(t.id) && t.status === "review" && t.draft_id
    );
    if (reviewSel.length === 0) return;

    setBulkReadying(true);
    setSelectedReviewIds(new Set());
    let failed = 0;
    try {
      for (const t of reviewSel) {
        try {
          const res = await fetch(`/api/publish/ready/${t.draft_id}`, { method: "POST" });
          if (!res.ok) failed++;
        } catch {
          failed++;
        }
      }
      await fetchTopics();
      if (failed > 0) alert(`${failed}개는 발행대기 전환에 실패했습니다 (본문·대표이미지 확인).`);
    } finally {
      setBulkReadying(false);
    }
  }

  const grouped = useMemo(() => groupBySection(topics), [topics]);
  // 현재 선택 가능한(queued) 후보 중 선택된 개수
  const selectedQueuedCount = topics.filter(
    (t) => selectedIds.has(t.id) && t.status === "queued"
  ).length;
  const queuedTopics = topics.filter((t) => t.status === "queued" && !t.is_stale);
  // 검수(review) 글 + 선택 개수
  const reviewTopics = topics.filter((t) => t.status === "review");
  const selectedReviewCount = topics.filter(
    (t) => selectedReviewIds.has(t.id) && t.status === "review"
  ).length;

  if (loading) {
    return <div className="p-8 text-zinc-500">불러오는 중...</div>;
  }

  return (
    <div className="min-h-screen flex-1 bg-zinc-50 dark:bg-zinc-950">
      <header className="border-b bg-white/90 backdrop-blur dark:border-zinc-800 dark:bg-zinc-900/90">
        <div className="mx-auto flex max-w-7xl flex-col gap-4 px-5 py-5 sm:px-6 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <h1 className="text-2xl font-black tracking-tight text-zinc-950 dark:text-zinc-50">Tistory Studio</h1>
            <p className="mt-1 text-sm text-zinc-500">티스토리 자동 수익화 운영 콘솔</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <HealthIndicator />
            <TistorySessionControl />
            <button
              onClick={() => suggestTopics(null)}
              disabled={suggesting !== null}
              className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-zinc-300 bg-white px-3.5 py-2 text-sm font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
              title="모든 카테고리에 신규 주제 추천 (트렌드·GSC 데이터 반영)"
            >
              <Wand2
                className={cn("h-3.5 w-3.5", suggesting === "*" && "animate-pulse")}
              />
              {suggesting === "*" ? "추천 중..." : "새 주제 추천"}
            </button>
            <Link
              href="/analytics"
              className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-zinc-300 px-3.5 py-2 text-sm font-medium hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
            >
              <BarChart3 className="h-3.5 w-3.5" /> Analytics
            </Link>
            <Link
              href="/ops"
              className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-zinc-300 px-3.5 py-2 text-sm font-medium hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
            >
              <Activity className="h-3.5 w-3.5" /> Ops
            </Link>
            <Link
              href="/taxonomy"
              className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-zinc-300 px-3.5 py-2 text-sm font-medium hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
            >
              <Tags className="h-3.5 w-3.5" /> Tags
            </Link>
            <span className="rounded-full bg-zinc-100 px-3 py-1.5 text-sm font-semibold text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">주제 {topics.length}개</span>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-8 px-5 py-6 sm:px-6">
        {pageError && <p role="alert" className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">{pageError}</p>}
        {suggestError && (
          <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
            추천 실패: {suggestError}
          </div>
        )}
        {suggestJob && (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-violet-200 bg-violet-50 px-4 py-3 text-sm text-violet-950 dark:border-violet-900 dark:bg-violet-950/40 dark:text-violet-100">
            <div className="min-w-0 flex-1">
              <div className="font-semibold">
                {suggestJob.payload.category ?? "전체 카테고리"} 주제 추천
                {suggestionActive ? ` · ${suggestJob.progress?.percent ?? 0}%` : ""}
              </div>
              <div className="mt-0.5 text-xs opacity-75">
                {suggestionActive
                  ? suggestJob.cancelRequested
                    ? "취소 요청을 처리하는 중입니다."
                    : suggestJob.progress?.message ?? "worker 실행 대기"
                  : suggestJob.status === "succeeded"
                    ? describeSuggestionOutcome(suggestJob.result)
                    : suggestJob.status === "cancelled"
                      ? "추천 작업이 취소되었습니다."
                      : suggestJob.error ?? "추천 작업이 실패했습니다."}
              </div>
            </div>
            {suggestionActive ? (
              <button
                onClick={cancelSuggestion}
                disabled={suggestJob.cancelRequested}
                className="rounded-md border border-violet-300 px-3 py-1.5 text-xs font-medium hover:bg-violet-100 disabled:opacity-50 dark:border-violet-700 dark:hover:bg-violet-900"
              >
                {suggestJob.cancelRequested ? "취소 중" : "취소"}
              </button>
            ) : (
              <>
                {(suggestJob.status === "failed" || suggestJob.status === "cancelled") && (
                  <button
                    onClick={retrySuggestion}
                    className="rounded-md bg-violet-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-violet-800"
                  >
                    재시도
                  </button>
                )}
                <button
                  onClick={dismissSuggestion}
                  className="rounded-md border border-violet-300 px-3 py-1.5 text-xs font-medium hover:bg-violet-100 dark:border-violet-700 dark:hover:bg-violet-900"
                >
                  닫기
                </button>
              </>
            )}
          </div>
        )}
        <StudioCommandCenter topics={reviewTopics} />
        <PublishBar readyCount={topics.filter((topic) => topic.status === "ready").length} onDone={fetchTopics} />
        {SECTIONS.map((sec) => {
          const groups = grouped[sec.key] ?? [];
          const itemCount = groups.reduce((sum, group) => sum + group.items.length, 0);
          return (
            <section key={sec.key} className="flex flex-col gap-3">
              <h2 className="flex items-center justify-between px-1 text-base font-semibold text-zinc-800 dark:text-zinc-200">
                <span>{sec.title}</span>
                <span className="text-xs font-normal text-zinc-400">{itemCount}</span>
              </h2>

              {/* 발행 후보 일괄 초안 생성 바 */}
              {sec.key === "candidates" && queuedTopics.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 rounded-md border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-800/50">
                  <label className="flex items-center gap-1.5 text-zinc-600 dark:text-zinc-300">
                    <input
                      type="checkbox"
                      className="h-3.5 w-3.5 accent-emerald-600"
                      checked={
                        selectedQueuedCount > 0 && selectedQueuedCount === queuedTopics.length
                      }
                      ref={(el) => {
                        if (el)
                          el.indeterminate =
                            selectedQueuedCount > 0 &&
                            selectedQueuedCount < queuedTopics.length;
                      }}
                      onChange={(e) => {
                        if (e.target.checked)
                          setSelectedIds(new Set(queuedTopics.map((t) => t.id)));
                        else setSelectedIds(new Set());
                      }}
                    />
                    전체 선택
                  </label>
                  <span className="text-zinc-400">
                    {selectedQueuedCount > 0
                      ? `${selectedQueuedCount}개 선택됨`
                      : "후보를 선택해 한 번에 생성 (동시 2개씩)"}
                  </span>
                  <button
                    onClick={generateSelected}
                    disabled={selectedQueuedCount === 0 || bulkRunning}
                    className="ml-auto inline-flex items-center gap-1.5 rounded-md bg-black px-3 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-40 dark:bg-white dark:text-black"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    {bulkRunning
                      ? "생성 중..."
                      : `선택 ${selectedQueuedCount || ""}개 초안 생성`}
                  </button>
                </div>
              )}

              {/* 검수 일괄 발행대기 전환 바 */}
              {sec.key === "candidates" && reviewTopics.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-xs dark:border-blue-900 dark:bg-blue-950/40">
                  <label className="flex items-center gap-1.5 text-zinc-600 dark:text-zinc-300">
                    <input
                      type="checkbox"
                      className="h-3.5 w-3.5 accent-blue-600"
                      checked={
                        selectedReviewCount > 0 && selectedReviewCount === reviewTopics.length
                      }
                      ref={(el) => {
                        if (el)
                          el.indeterminate =
                            selectedReviewCount > 0 &&
                            selectedReviewCount < reviewTopics.length;
                      }}
                      onChange={(e) => {
                        if (e.target.checked)
                          setSelectedReviewIds(new Set(reviewTopics.map((t) => t.id)));
                        else setSelectedReviewIds(new Set());
                      }}
                    />
                    검수 전체 선택
                  </label>
                  <span className="text-zinc-400">
                    {selectedReviewCount > 0
                      ? `${selectedReviewCount}개 선택됨`
                      : "검수 완료된 글을 한 번에 발행대기로"}
                  </span>
                  <button
                    onClick={readySelected}
                    disabled={selectedReviewCount === 0 || bulkReadying}
                    className="ml-auto inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-40"
                  >
                    <Send className="h-3.5 w-3.5" />
                    {bulkReadying
                      ? "전환 중..."
                      : `선택 ${selectedReviewCount || ""}개 발행대기로`}
                  </button>
                </div>
              )}

              {sec.key === "scheduled" && itemCount > 0 && (
                <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
                  예약 취소는 앱 상태만 발행대기로 되돌립니다. 티스토리에 이미 등록된 실제 예약글은 티스토리 관리자에서 직접 삭제해야 하며, 취소 후 글은 위 발행대기 목록에서 다시 확인할 수 있습니다.
                </div>
              )}

              {itemCount === 0 && sec.key !== "candidates" ? (
                <div className="rounded-lg border border-dashed border-zinc-300 px-3 py-6 text-center text-xs text-zinc-400 dark:border-zinc-700">
                  비어 있음
                </div>
              ) : (
                <div className="flex flex-col gap-4">
                  {groups.map((g) => {
                    const groupKey = `${sec.key}::${g.category}`;
                    const isCollapsed = collapsed.has(groupKey);
                    const style = categoryUiStyle(g.category);
                    const sub = subCategory(g.category);
                    return (
                      <div key={g.category} className="flex flex-col gap-2">
                        <div
                          className={cn(
                            "group flex items-center justify-between gap-2 overflow-hidden rounded-md transition",
                            style.bg
                          )}
                        >
                          <button
                            onClick={() => toggleGroup(groupKey)}
                            className="flex min-w-0 flex-1 items-center text-left hover:brightness-105"
                          >
                            <span className={cn("h-8 w-1.5 shrink-0", style.bar)} />
                              <span
                                className={cn(
                                  "ml-2 flex min-w-0 items-center gap-1.5",
                                  style.text
                                )}
                              >
                              {isCollapsed ? (
                                <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-70" />
                              ) : (
                                <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-70" />
                              )}
                              <span className="truncate text-sm font-semibold tracking-tight">
                                {sub}
                              </span>
                            </span>
                          </button>
                          <div className="flex shrink-0 items-center gap-1.5 pr-2">
                            <span
                              className={cn(
                                "rounded-full px-2 py-0.5 text-[11px] tabular-nums font-semibold",
                                style.badge
                              )}
                            >
                              {g.items.length}
                            </span>
                            {sec.key === "candidates" && (
                              <button
                                onClick={() => suggestTopics(g.category)}
                                disabled={suggesting !== null}
                                className={cn(
                                  "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium transition disabled:opacity-50",
                                  style.text,
                                  "hover:bg-white/60 dark:hover:bg-black/30"
                                )}
                                title={`이 카테고리에 신규 주제 추천 (5개)`}
                              >
                                <RefreshCw
                                  className={cn(
                                    "h-3 w-3",
                                    suggesting === g.category && "animate-spin"
                                  )}
                                />
                                {suggesting === g.category ? "추천 중" : "새 주제 추천"}
                              </button>
                            )}
                          </div>
                        </div>
                        {!isCollapsed && (
                          <div className="grid grid-cols-1 gap-2 pl-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                            {g.items.length === 0 && sec.key === "candidates" ? (
                              <div className="rounded-lg border border-dashed border-zinc-300 px-3 py-4 text-xs text-zinc-400 dark:border-zinc-700 sm:col-span-2 lg:col-span-3 xl:col-span-4">
                                이 카테고리 후보가 없습니다. 오른쪽 `새 주제 추천` 버튼으로 후보를 추가하세요.
                              </div>
                            ) : null}
                            {g.items.map((t) => (
                              <TopicCard
                                key={t.id}
                                topic={t}
                                creating={creatingMap.get(t.id) ?? null}
                                isNew={newIds.has(t.id)}
                                onGenerate={() => generateDraft(t.id)}
                                onCancel={() => cancelGeneration(t.id)}
                                onDelete={
                                  deletableStatus(t.status) && !deleteBlockedReason(t)
                                    ? () => deleteTopic(t.id)
                                    : undefined
                                }
                                deleteBlockedReason={
                                  deletableStatus(t.status) ? deleteBlockedReason(t) : undefined
                                }
                                onRevert={
                                  t.status === "scheduled"
                                    ? () => revertSchedule(t.id, t.draft_id)
                                    : undefined
                                }
                                selectable={
                                  (t.status === "queued" && !t.is_stale && !creatingMap.has(t.id)) ||
                                  t.status === "review"
                                }
                                selected={
                                  t.status === "review"
                                    ? selectedReviewIds.has(t.id)
                                    : selectedIds.has(t.id)
                                }
                                onToggleSelect={() =>
                                  t.status === "review"
                                    ? toggleReviewSelect(t.id)
                                    : toggleSelect(t.id)
                                }
                              />
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          );
        })}
      </main>
    </div>
  );
}

function groupBySection(
  topics: TopicRow[]
): Record<Section, { category: string; items: TopicRow[] }[]> {
  const order: Record<Section, Map<string, TopicRow[]>> = {
    ready: new Map(),
    scheduled: new Map(),
    candidates: new Map(),
    published: new Map(),
  };
  for (const t of topics) {
    const sec = sectionOf(t.status);
    if (!sec) continue;
    const map = order[sec];
    if (!map.has(t.category)) map.set(t.category, []);
    map.get(t.category)!.push(t);
  }
  for (const category of CATEGORY_OPTIONS) {
    if (!order.candidates.has(category)) order.candidates.set(category, []);
  }
  // 섹션 안에서도 status 우선순위로 정렬: review > drafting > queued (한눈에 잡히도록)
  const STATUS_RANK: Record<Status, number> = {
    review: 0,
    ready: 1,
    thumbnailing: 2,
    drafting: 3,
    queued: 4,
    scheduled: 5,
    published: 6,
    archived: 7,
  };
  const result: Record<Section, { category: string; items: TopicRow[] }[]> = {
    ready: [],
    scheduled: [],
    candidates: [],
    published: [],
  };
  for (const sec of Object.keys(order) as Section[]) {
    for (const [category, items] of order[sec]) {
      items.sort(
        (a, b) =>
          STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
          topicPriority(b) - topicPriority(a) ||
          a.id - b.id
      );
      result[sec].push({ category, items });
    }
  }
  return result;
}

function collectGroupKeys(topics: TopicRow[], status: Status, sec: Section): string[] {
  const set = new Set<string>();
  for (const t of topics) {
    if (t.status === status) set.add(`${sec}::${t.category}`);
  }
  return [...set];
}

function nowMs(): number {
  return Date.now();
}

function creatingStateFromJob(
  job: DraftJobView,
  previous?: CreatingState
): CreatingState {
  const progress = job.progress;
  const now = nowMs();
  return {
    topicId: job.payload.topicId,
    jobId: job.id,
    draftId: progress?.draftId ?? previous?.draftId ?? null,
    status: job.status === "running" ? "running" : "pending",
    cancelRequested: job.cancelRequested,
    startedAt: progress?.startedAt ?? previous?.startedAt ?? now,
    phase: progress?.phase ?? previous?.phase ?? "drafting",
    outputTokens: progress?.outputTokens ?? previous?.outputTokens ?? 0,
    outputChars: progress?.outputChars ?? previous?.outputChars ?? 0,
    estimatedTotal: progress?.estimatedTotal ?? previous?.estimatedTotal ?? 5000,
    lastTokenAt: progress?.lastTokenAt ?? previous?.lastTokenAt ?? now,
    thumbsDone: progress?.thumbsDone ?? previous?.thumbsDone ?? 0,
    thumbsFailed: progress?.thumbsFailed ?? previous?.thumbsFailed ?? 0,
    thumbsTotal: progress?.thumbsTotal ?? previous?.thumbsTotal ?? 1,
  };
}
