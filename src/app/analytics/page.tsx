"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, ExternalLink, AlertCircle, RefreshCw } from "lucide-react";
import { AnalyticsStrategyPerformance } from "@/components/AnalyticsStrategyPerformance";
import type { StrategyPerformance } from "@/lib/analytics-types";

interface PageRow {
  url: string;
  title: string | null;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

interface QueryRow {
  query: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

interface Summary {
  range: { start: string; end: string; days: number };
  totals: { clicks: number; impressions: number; ctr: number; position: number };
  pages: PageRow[];
  queries: QueryRow[];
  fetchedAt: string;
  cached: boolean;
}

interface RefreshCandidate {
  page: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
  reasons: string[];
  completedCount: number;
  baselineCtr: number | null;
  lastCompletedAt: string | null;
  effectVerdict: "improved" | "declined" | "flat" | "pending" | "insufficient" | null;
  effectLabel: string | null;
}

interface AuditRow {
  url: string;
  title: string | null;
  impressions: number;
  clicks: number;
  ctr: number;
  position: number;
  ageDays: number | null;
  verdict: "healthy" | "watch" | "improve" | "prune" | "too_new";
  reason: string;
  recommendation: string;
}

interface AuditSummary {
  healthy: number;
  watch: number;
  improve: number;
  prune: number;
  too_new: number;
  total: number;
}

interface RefreshTask {
  id: number;
  page: string;
  impressions: number;
  ctr: number;
  position: number;
  status: string;
  suggested_title: string | null;
  suggested_meta: string | null;
  suggested_intro: string | null;
  applied_at: string | null;
  apply_result: string | null;
  suggested_diagnosis: string | null;
  suggestion_revision: number;
  suggestJob: {
    id: number;
    status: string | null;
    progress: { percent?: number; message?: string } | null;
    error: string | null;
  } | null;
  applyOperation: {
    attemptId: number;
    state: string;
    jobId: number | null;
    jobStatus: string | null;
    progress: { percent?: number; message?: string } | null;
    error: string | null;
    diagnosticsDir: string | null;
    resolutionOutcome: string | null;
  } | null;
}

const DAYS_OPTIONS = [7, 28, 90];

export default function AnalyticsPage() {
  const [initialError] = useState(initialGscError);
  const [days, setDays] = useState<number>(28);
  const [data, setData] = useState<Summary | null>(null);
  const [loading, setLoading] = useState(!initialError);
  const [authError, setAuthError] = useState(false);
  const [error, setError] = useState<string | null>(initialError);
  const [refreshCandidates, setRefreshCandidates] = useState<RefreshCandidate[]>([]);
  const [candidatesLoading, setCandidatesLoading] = useState(false);
  const [candidatesPage, setCandidatesPage] = useState(1);
  const [measuring, setMeasuring] = useState(false);
  const [measureJobId, setMeasureJobId] = useState<number | null>(null);
  const [auditRows, setAuditRows] = useState<AuditRow[]>([]);
  const [auditSummary, setAuditSummary] = useState<AuditSummary | null>(null);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditLoaded, setAuditLoaded] = useState(false);
  const [queuedRefreshPages, setQueuedRefreshPages] = useState<Set<string>>(new Set());
  const [queuingPage, setQueuingPage] = useState<string | null>(null);
  const [refreshMessage, setRefreshMessage] = useState<string | null>(null);
  const [rewriteTasks, setRewriteTasks] = useState<RefreshTask[]>([]);
  const [strategyPerformance, setStrategyPerformance] = useState<StrategyPerformance | null>(null);
  // 개선안 생성(suggest)은 동시 다수 허용 → 진행 중 id 집합으로 추적.
  const [suggestingIds, setSuggestingIds] = useState<Set<number>>(new Set());
  // 수정 진행(apply)·삭제는 Playwright 단일 세션이라 직렬 — 한 번에 하나만.
  const [applyBusyId, setApplyBusyId] = useState<number | null>(null);
  const [applyBusyAction, setApplyBusyAction] = useState<"apply" | "done" | null>(null);
  // 일괄 개선안 생성 진행 여부.
  const [bulkSuggesting, setBulkSuggesting] = useState(false);
  // 일괄 수정 진행 여부.
  const [bulkApplying, setBulkApplying] = useState(false);

  // '등록됨' 상태는 아직 작업 중(완료 전)인 리라이트 작업에서만 파생.
  // 완료 여부·CTR 비교는 후보(candidate)의 영구 이력(completedCount·baselineCtr)에서 오므로,
  // 리라이트 작업을 삭제해도 '1회 완료 업데이트'·'재업데이트'는 그대로 유지된다.
  const activePages = new Set<string>(
    rewriteTasks.filter((t) => t.status !== "done").map((t) => t.page)
  );

  // 일괄 생성 대상 — 완료 전·개선안 미생성·현재 생성 중이 아닌 작업 수.
  const pendingSuggestCount = rewriteTasks.filter(
    (t) => t.status !== "done" && !t.suggested_title && !suggestingIds.has(t.id)
  ).length;

  // 일괄 수정 대상 — 완료 전·개선안 있음(=수정 진행 가능)인 작업 수.
  const pendingApplyCount = rewriteTasks.filter(
    (t) => t.status !== "done" && Boolean(t.suggested_title)
  ).length;

  // OAuth 콜백 파라미터 처리 — 마운트 시 1회. setState 없이 URL만 정리.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("gsc_connected") || params.get("gsc_error")) {
      window.history.replaceState({}, "", "/analytics");
    }
  }, []);

  useEffect(() => {
    if (initialError) return;
    let cancelled = false;
    Promise.all([
      fetch(`/api/gsc/summary?days=${days}`),
      fetch(`/api/gsc/strategy-performance?days=${days}`),
    ])
      .then(async ([summaryRes, strategyRes]) => {
        if (cancelled) return;
        if (summaryRes.status === 401) {
          setAuthError(true);
          return;
        }
        if (!summaryRes.ok) {
          const j = await summaryRes.json().catch(() => ({}));
          setError(j.error ?? "조회 실패");
          return;
        }
        setData(await summaryRes.json());
        if (strategyRes.ok) setStrategyPerformance(await strategyRes.json());
        else setStrategyPerformance(null);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [days, initialError]);

  // GSC 리프레시 큐 후보를 최신값으로 다시 불러온다 (새로고침 버튼·마운트 공용).
  // resetPage=true일 때만 1페이지로 이동(명시적 새로고침). 큐 등록 등 갱신 시엔 현재 페이지 유지.
  async function loadRefreshCandidates(resetPage = false) {
    setCandidatesLoading(true);
    try {
      const res = await fetch("/api/gsc/refresh-candidates", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as { candidates?: RefreshCandidate[] };
      setRefreshCandidates(data.candidates ?? []);
      if (resetPage) setCandidatesPage(1);
    } catch {
      // 무시 — 패널만 비어 보임
    } finally {
      setCandidatesLoading(false);
    }
  }


  // 글 품질 재점검 — GSC 90일 성과로 저성과 글을 분류 (수동 실행, 무거운 호출이라 on-demand).
  async function loadContentAudit() {
    if (auditLoading) return;
    setAuditLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/gsc/content-audit", { cache: "no-store" });
      const d = (await res.json().catch(() => ({}))) as {
        rows?: AuditRow[];
        summary?: AuditSummary;
        error?: string;
      };
      if (!res.ok) throw new Error(d.error ?? `HTTP ${res.status}`);
      setAuditRows(d.rows ?? []);
      setAuditSummary(d.summary ?? null);
      setAuditLoaded(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuditLoading(false);
    }
  }

  // 리라이트 효과 측정 — +21일 지난 글을 GSC로 재조회해 baseline 대비 CTR 변화 기록.
  async function measureRewriteEffects() {
    if (measuring) return;
    setMeasuring(true);
    setRefreshMessage(null);
    try {
      const res = await fetch("/api/gsc/refresh-tasks/measure", { method: "POST" });
      const data = (await res.json().catch(() => ({}))) as {
        jobId?: number;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setMeasureJobId(data.jobId ?? null);
      setRefreshMessage("효과 측정 작업을 등록했습니다.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setMeasuring(false);
    }
  }

  useEffect(() => {
    if (initialError || authError) return;
    let cancelled = false;
    fetch("/api/gsc/refresh-candidates", { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) return;
        const data = (await res.json()) as { candidates?: RefreshCandidate[] };
        if (!cancelled) setRefreshCandidates(data.candidates ?? []);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [authError, initialError]);

  const hasActiveRewriteJobs = rewriteTasks.some((task) =>
    [task.suggestJob?.status, task.applyOperation?.jobStatus]
      .some((status) => status === "pending" || status === "running")
  );
  const hadActiveRewriteJobs = useRef(false);

  useEffect(() => {
    if (hasActiveRewriteJobs) {
      hadActiveRewriteJobs.current = true;
      return;
    }
    if (!hadActiveRewriteJobs.current) return;
    hadActiveRewriteJobs.current = false;
    void loadRefreshCandidates();
  }, [hasActiveRewriteJobs]);

  useEffect(() => {
    if (!hasActiveRewriteJobs && measureJobId === null) return;
    const timer = window.setInterval(async () => {
      await loadRewriteTasks();
      if (measureJobId === null) return;
      const response = await fetch(`/api/gsc/refresh-tasks/jobs/${measureJobId}`, { cache: "no-store" });
      if (!response.ok) return;
      const body = (await response.json()) as {
        job?: { status?: string; result?: { measured?: number; remaining?: number } };
      };
      const status = body.job?.status;
      if (!status || !["succeeded", "failed", "cancelled"].includes(status)) return;
      setMeasuring(false);
      setMeasureJobId(null);
      if (status === "succeeded") {
        setRefreshMessage(`효과 측정 완료: ${body.job?.result?.measured ?? 0}개 측정, 남은 대기 ${body.job?.result?.remaining ?? 0}개.`);
        await loadRefreshCandidates();
      } else {
        setError(`효과 측정 작업이 ${status === "failed" ? "실패" : "취소"}되었습니다.`);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveRewriteJobs, measureJobId]);


  async function loadRewriteTasks() {
    try {
      const res = await fetch("/api/gsc/refresh-tasks?limit=50");
      if (!res.ok) return;
      const data = (await res.json()) as { tasks?: RefreshTask[]; measureJob?: { id: number } | null };
      setRewriteTasks(data.tasks ?? []);
      if (data.measureJob) {
        setMeasureJobId((current) => current ?? data.measureJob!.id);
        setMeasuring(true);
      }
    } catch {
      // 무시 — 패널만 비어 보임
    }
  }

  useEffect(() => {
    if (initialError || authError) return;
    let cancelled = false;
    fetch("/api/gsc/refresh-tasks?limit=50")
      .then(async (res) => {
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { tasks?: RefreshTask[] };
        if (!cancelled) setRewriteTasks(data.tasks ?? []);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [authError, initialError]);

  async function queueRefreshCandidate(row: RefreshCandidate) {
    if (queuingPage) return;
    setQueuingPage(row.page);
    setRefreshMessage(null);
    try {
      const res = await fetch("/api/gsc/refresh-tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(row),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setQueuedRefreshPages((prev) => new Set(prev).add(row.page));
      setRefreshMessage("리라이트 작업 큐에 등록했습니다. 아래 '리라이트 작업' 패널에서 개선안을 생성하세요.");
      await loadRewriteTasks();
      await loadRefreshCandidates();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setQueuingPage(null);
    }
  }

  // 품질 재점검 결과의 글을 리라이트 큐에 등록 (improve/watch 행 → 개선 작업).
  async function queueAuditRow(row: AuditRow) {
    if (queuingPage) return;
    setQueuingPage(row.url);
    setRefreshMessage(null);
    try {
      const res = await fetch("/api/gsc/refresh-tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          page: row.url,
          clicks: row.clicks,
          impressions: row.impressions,
          ctr: row.ctr,
          position: row.position,
          reasons: [row.reason],
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setQueuedRefreshPages((prev) => new Set(prev).add(row.url));
      setRefreshMessage("리라이트 작업 큐에 등록했습니다. '리라이트 작업' 패널에서 개선안을 생성하세요.");
      await loadRewriteTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setQueuingPage(null);
    }
  }

  // 개선안 생성 (LLM) — 제목·메타·도입부 제안을 만들어 작업에 저장.
  // suggest는 글마다 독립적이라 동시에 여러 개 돌려도 안전하다.
  // refresh 옵션이 false면 호출자가 끝나고 한 번에 목록을 갱신한다(일괄 생성용).
  async function suggestRewrite(task: RefreshTask, opts?: { refresh?: boolean }): Promise<boolean> {
    if (suggestingIds.has(task.id)) return false;
    setSuggestingIds((prev) => new Set(prev).add(task.id));
    setRefreshMessage(null);
    let ok = false;
    try {
      const res = await fetch("/api/gsc/refresh-tasks/suggest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: task.id }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      ok = true;
      if (opts?.refresh !== false) {
        setRefreshMessage("개선안 생성 작업을 등록했습니다. 진행 상태는 자동으로 갱신됩니다.");
        await loadRewriteTasks();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSuggestingIds((prev) => {
        const next = new Set(prev);
        next.delete(task.id);
        return next;
      });
    }
    return ok;
  }

  // 일괄 개선안 생성 — 요청은 enqueue만 하고 실제 생성은 durable worker가 처리한다.
  async function suggestAllPending() {
    if (bulkSuggesting) return;
    const pending = rewriteTasks.filter(
      (t) => t.status !== "done" && !t.suggested_title && !suggestingIds.has(t.id)
    );
    if (pending.length === 0) {
      setRefreshMessage("개선안을 생성할 대기 작업이 없습니다.");
      return;
    }
    setBulkSuggesting(true);
    setRefreshMessage(`대기 작업 ${pending.length}개의 개선안을 생성하는 중...`);
    let done = 0;
    try {
      const results = await Promise.all(pending.map((task) => suggestRewrite(task, { refresh: false })));
      done = results.filter(Boolean).length;
      await loadRewriteTasks();
      setRefreshMessage(`개선안 생성 작업 등록 완료 — ${done}/${pending.length}개.`);
    } finally {
      setBulkSuggesting(false);
    }
  }

  // 자동 수정 작업 등록. Playwright 실행과 직렬화는 worker/resource lease가 담당한다.
  async function runApply(task: RefreshTask): Promise<boolean> {
    const res = await fetch("/api/gsc/refresh-tasks/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: task.id }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      result?: { introReplaced: boolean; imagesBefore: number; imagesAfter: number };
    };
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return true;
  }

  // 자동 수정 요청은 즉시 durable queue에 들어가며 진행 상태를 polling한다.
  async function applyRewrite(task: RefreshTask) {
    if (applyBusyId !== null || bulkApplying) return;
    if (!window.confirm(`이 글의 제목과 도입부를 자동으로 수정합니다.\n\n${task.suggested_title}\n\n진행할까요? (본문·이미지는 그대로 유지됩니다)`)) {
      return;
    }
    setApplyBusyId(task.id);
    setApplyBusyAction("apply");
    setRefreshMessage(null);
    try {
      await runApply(task);
      setRefreshMessage("자동 수정 작업을 등록했습니다. 티스토리 쓰기는 발행 작업과 직렬 실행됩니다.");
      await loadRewriteTasks();
      await loadRefreshCandidates();
    } catch (err) {
      setError(`자동 수정 실패: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setApplyBusyId(null);
      setApplyBusyAction(null);
    }
  }

  // 일괄 수정은 모두 enqueue하고 worker의 tistory.write resource lease가 직렬화한다.
  async function applyAllPending() {
    if (bulkApplying || applyBusyId !== null) return;
    const targets = rewriteTasks.filter((t) => t.status !== "done" && Boolean(t.suggested_title));
    if (targets.length === 0) {
      setRefreshMessage("수정 진행할 작업이 없습니다. 먼저 개선안을 생성하세요.");
      return;
    }
    if (
      !window.confirm(
        `개선안이 있는 ${targets.length}개 글의 제목·도입부 수정 작업을 등록합니다.\nworker가 발행 작업과 충돌하지 않게 순서대로 실행합니다.\n진행할까요?`
      )
    ) {
      return;
    }
    setBulkApplying(true);
    setRefreshMessage(`일괄 수정 작업 등록 중... 0/${targets.length}`);
    let done = 0;
    let failed = 0;
    try {
      for (const task of targets) {
        setApplyBusyId(task.id);
        setApplyBusyAction("apply");
        try {
          await runApply(task);
          done++;
        } catch {
          failed++;
        } finally {
          setApplyBusyId(null);
          setApplyBusyAction(null);
        }
        setRefreshMessage(`일괄 수정 작업 등록 중... ${done + failed}/${targets.length}`);
      }
      await loadRewriteTasks();
      setRefreshMessage(`일괄 수정 작업 등록 완료 — ${done}/${targets.length}${failed ? `, 등록 실패 ${failed}개` : ""}.`);
    } finally {
      setBulkApplying(false);
    }
  }


  async function cancelRewriteOperation(task: RefreshTask) {
    const jobId = [task.applyOperation?.jobStatus, task.suggestJob?.status]
      .map((status, index) => ({ status, id: index === 0 ? task.applyOperation?.jobId : task.suggestJob?.id }))
      .find((item) => item.id && (item.status === "pending" || item.status === "running"))?.id;
    if (!jobId) return;
    const res = await fetch(`/api/gsc/refresh-tasks/jobs/${jobId}/cancel`, { method: "POST" });
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) setError(body.error ?? `HTTP ${res.status}`);
    await loadRewriteTasks();
  }

  async function retryRewriteOperation(task: RefreshTask) {
    const jobId = task.applyOperation?.jobStatus === "failed" || task.applyOperation?.jobStatus === "cancelled"
      ? task.applyOperation.jobId
      : task.suggestJob?.status === "failed" || task.suggestJob?.status === "cancelled"
      ? task.suggestJob.id
      : null;
    if (!jobId) return;
    const res = await fetch(`/api/gsc/refresh-tasks/jobs/${jobId}/retry`, { method: "POST" });
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) setError(body.error ?? `HTTP ${res.status}`);
    await loadRewriteTasks();
  }

  // 작업 삭제 — 리라이트 작업에 글을 계속 쌓아두지 않고 목록에서 제거.
  async function deleteRewriteTask(task: RefreshTask) {
    if (applyBusyId !== null) return;
    setApplyBusyId(task.id);
    setApplyBusyAction("done");
    setRefreshMessage(null);
    try {
      const res = await fetch(`/api/gsc/refresh-tasks?id=${task.id}`, {
        method: "DELETE",
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setRefreshMessage("작업을 삭제했습니다.");
      // 로컬 '방금 등록' 표시 제거 — 완료 여부·CTR 비교는 후보의 영구 이력에서 오므로
      // 삭제해도 '1회 완료 업데이트'·'재업데이트' 버튼은 그대로 유지된다.
      setQueuedRefreshPages((prev) => {
        const next = new Set(prev);
        next.delete(task.page);
        return next;
      });
      await loadRewriteTasks();
      await loadRefreshCandidates();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplyBusyId(null);
      setApplyBusyAction(null);
    }
  }

  if (authError) {
    return (
      <div className="min-h-screen flex-1 bg-zinc-50 dark:bg-zinc-950">
        <Header />
        <main className="mx-auto max-w-3xl px-6 py-16">
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-8 text-center dark:border-amber-900 dark:bg-amber-950">
            <AlertCircle className="mx-auto h-10 w-10 text-amber-600" />
            <h2 className="mt-4 text-lg font-semibold">Google Search Console 연결 필요</h2>
            <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
              구글 계정으로 1회 로그인하면 사이트의 검색 노출 데이터를 가져올 수 있어요.
            </p>
            <a
              href="/api/gsc/auth"
              className="mt-6 inline-flex items-center gap-2 rounded-md bg-black px-4 py-2 text-sm font-medium text-white hover:bg-zinc-800 dark:bg-white dark:text-black"
            >
              Google로 연결하기
            </a>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex-1 bg-zinc-50 dark:bg-zinc-950">
      <Header />

      <main className="mx-auto max-w-7xl px-6 py-6">
        <div className="mb-6 flex items-center justify-between">
          <div>
            <h1 className="text-xl font-bold tracking-tight">📊 검색 성과</h1>
            {data && (
              <p className="text-xs text-zinc-500">
                {data.range.start} ~ {data.range.end} (최근 {data.range.days}일) ·{" "}
                {data.cached ? "캐시" : "최신"} · {new Date(data.fetchedAt).toLocaleString()}
              </p>
            )}
          </div>
          <div className="flex items-center gap-2">
            <div className="flex rounded-md border border-zinc-300 bg-white text-xs dark:border-zinc-700 dark:bg-zinc-900">
            {DAYS_OPTIONS.map((d) => (
                <button
                  key={d}
                  onClick={() => {
                    setDays(d);
                    setLoading(true);
                    setError(null);
                    setAuthError(false);
                  }}
                  disabled={loading}
                  className={`px-3 py-1.5 disabled:opacity-60 ${
                    days === d
                      ? "bg-black text-white dark:bg-white dark:text-black"
                      : "text-zinc-600 dark:text-zinc-400"
                  }`}
                >
                  {d}일
                </button>
              ))}
            </div>
            {loading && data && (
              <span className="text-xs text-zinc-400">불러오는 중...</span>
            )}
          </div>
        </div>

        {error && (
          <div className="mb-4 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
            {error}
          </div>
        )}
        {refreshMessage && (
          <div className="mb-4 rounded-md border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-200">
            {refreshMessage}
          </div>
        )}

        {loading && !data && (
          <div className="text-sm text-zinc-500">불러오는 중...</div>
        )}

        {data && (
          <>
            <section className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-4">
              <Stat label="클릭" value={data.totals.clicks.toLocaleString()} />
              <Stat label="노출" value={data.totals.impressions.toLocaleString()} />
              <Stat
                label="평균 CTR"
                value={(data.totals.ctr * 100).toFixed(2) + "%"}
              />
              <Stat label="평균 순위" value={data.totals.position.toFixed(1)} />
            </section>

            <AnalyticsStrategyPerformance data={strategyPerformance} />

            <section className="grid grid-cols-1 gap-6 lg:grid-cols-3">
              <div className="lg:col-span-2">
                <SectionTitle>📄 글별 성과 (TOP 20)</SectionTitle>
                <PagesTable rows={data.pages.slice(0, 20)} />
                {data.pages.length === 0 && <EmptyHint days={data.range.days} />}
              </div>

              <div>
                <SectionTitle>🔍 유입 검색어 (TOP 20)</SectionTitle>
                <QueriesTable rows={data.queries.slice(0, 20)} />
                {data.queries.length === 0 && <EmptyHint days={data.range.days} />}
              </div>
            </section>

            {data.pages.length > 0 && (
              <section className="mt-8">
                <SectionTitle>💡 리라이트 후보 — 노출은 많은데 CTR이 낮은 글</SectionTitle>
                <ImprovementsTable rows={improvementCandidates(data.pages)} />
              </section>
            )}

            {data.queries.length > 0 && (
              <section className="mt-8">
                <SectionTitle>🧩 검색어 보강 후보</SectionTitle>
                <KeywordOpportunities rows={keywordOpportunities(data.queries)} />
              </section>
            )}

            <section className="mt-8">
              <div className="mb-2 flex items-center justify-between">
                <SectionTitle>🔧 GSC 리프레시 큐</SectionTitle>
                <div className="flex items-center gap-1.5">
                  <button
                    onClick={measureRewriteEffects}
                    disabled={measuring}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-300 bg-white px-2 py-1 text-[11px] font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
                    title="리라이트 후 21일 지난 글의 CTR 변화를 측정합니다"
                  >
                    {measuring ? "측정 중..." : "효과 측정"}
                  </button>
                  <button
                    onClick={() => loadRefreshCandidates(true)}
                    disabled={candidatesLoading}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-300 bg-white px-2 py-1 text-[11px] font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
                    title="GSC에서 최신 데이터를 다시 불러옵니다"
                  >
                    <RefreshCw className={`h-3 w-3 ${candidatesLoading ? "animate-spin" : ""}`} />
                    {candidatesLoading ? "불러오는 중" : "새로고침"}
                  </button>
                </div>
              </div>
              <RefreshCandidatesTable
                rows={refreshCandidates}
                page={candidatesPage}
                onPageChange={setCandidatesPage}
                queuedPages={queuedRefreshPages}
                activePages={activePages}
                queuingPage={queuingPage}
                onQueue={queueRefreshCandidate}
              />
            </section>

            <section className="mt-8">
              <div className="mb-2 flex items-center justify-between gap-2">
                <SectionTitle>✏️ 리라이트 작업 — 제목·도입부 개선 및 자동 수정</SectionTitle>
                <div className="flex shrink-0 items-center gap-1.5">
                  {pendingSuggestCount > 0 && (
                    <button
                      onClick={suggestAllPending}
                      disabled={bulkSuggesting || bulkApplying}
                      className="inline-flex items-center gap-1 rounded-md border border-zinc-300 bg-white px-2 py-1 text-[11px] font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
                      title="개선안이 아직 없는 작업의 개선안을 동시에 생성합니다"
                    >
                      {bulkSuggesting ? "생성 중..." : `대기 중 전체 개선안 생성 (${pendingSuggestCount})`}
                    </button>
                  )}
                  {pendingApplyCount > 0 && (
                    <button
                      onClick={applyAllPending}
                      disabled={bulkApplying || bulkSuggesting || applyBusyId !== null}
                      className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                      title="개선안이 있는 모든 작업을 순서대로 하나씩 자동 수정합니다 (글당 20~40초)"
                    >
                      {bulkApplying ? "수정 진행 중..." : `전체 수정 진행 (${pendingApplyCount})`}
                    </button>
                  )}
                </div>
              </div>
              <RewriteTasksPanel
                tasks={rewriteTasks}
                suggestingIds={suggestingIds}
                applyBusyId={applyBusyId}
                applyBusyAction={applyBusyAction}
                bulkSuggesting={bulkSuggesting}
                bulkApplying={bulkApplying}
                onSuggest={(t) => suggestRewrite(t)}
                onApply={applyRewrite}
                onDelete={deleteRewriteTask}
                onCancel={cancelRewriteOperation}
                onRetry={retryRewriteOperation}
              />
            </section>


            <section className="mt-8">
              <div className="mb-2 flex items-center justify-between">
                <SectionTitle>🩺 글 품질 재점검 — 저성과 글 정리</SectionTitle>
                <button
                  onClick={loadContentAudit}
                  disabled={auditLoading}
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-300 bg-white px-2 py-1 text-[11px] font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
                  title="GSC 90일 성과로 노출 거의 없는 글을 찾아 정리 권장을 제시합니다"
                >
                  {auditLoading ? "분석 중..." : auditLoaded ? "다시 분석" : "분석 실행"}
                </button>
              </div>
              <ContentAuditPanel
                rows={auditRows}
                summary={auditSummary}
                loaded={auditLoaded}
                loading={auditLoading}
                onQueue={queueAuditRow}
                queuingPage={queuingPage}
                queuedPages={queuedRefreshPages}
                activePages={activePages}
              />
            </section>
          </>
        )}
      </main>
    </div>
  );
}

function initialGscError(): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get("gsc_error");
}

function Header() {
  return (
    <header className="border-b bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <div className="mx-auto flex max-w-7xl items-center justify-between px-6 py-4">
        <div className="flex items-center gap-3">
          <Link
            href="/"
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-sm text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
          >
            <ArrowLeft className="h-4 w-4" /> Studio
          </Link>
          <span className="text-xs text-zinc-400">|</span>
          <h1 className="text-sm font-semibold">Tistory Studio · Analytics</h1>
        </div>
      </div>
    </header>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
      <div className="text-[11px] uppercase tracking-wide text-zinc-500">{label}</div>
      <div className="mt-1 text-2xl font-bold tabular-nums">{value}</div>
    </div>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="mb-2 text-sm font-semibold text-zinc-700 dark:text-zinc-300">{children}</h2>
  );
}

function PagesTable({ rows }: { rows: PageRow[] }) {
  return (
    <div className="overflow-hidden rounded-lg border bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <table className="w-full text-xs">
        <thead className="bg-zinc-50 text-left text-[10px] uppercase tracking-wide text-zinc-500 dark:bg-zinc-950">
          <tr>
            <th className="px-3 py-2">제목 / URL</th>
            <th className="px-3 py-2 text-right">클릭</th>
            <th className="px-3 py-2 text-right">노출</th>
            <th className="px-3 py-2 text-right">CTR</th>
            <th className="px-3 py-2 text-right">순위</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t dark:border-zinc-800">
              <td className="px-3 py-2">
                <PageCell row={r} />
              </td>
              <td className="px-3 py-2 text-right tabular-nums font-medium">{r.clicks}</td>
              <td className="px-3 py-2 text-right tabular-nums text-zinc-600 dark:text-zinc-400">
                {r.impressions}
              </td>
              <td className="px-3 py-2 text-right tabular-nums text-zinc-600 dark:text-zinc-400">
                {(r.ctr * 100).toFixed(1)}%
              </td>
              <td className="px-3 py-2 text-right tabular-nums text-zinc-600 dark:text-zinc-400">
                {r.position.toFixed(1)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PageCell({ row }: { row: PageRow }) {
  const slug = row.url.replace(/^https?:\/\/[^/]+/, "") || "/";
  const label = row.title ?? slug;
  return (
    <a
      href={row.url}
      target="_blank"
      rel="noreferrer"
      className="group inline-flex max-w-[420px] items-center gap-1"
      title={row.url}
    >
      <span className="truncate font-medium text-zinc-800 group-hover:underline dark:text-zinc-200">
        {label}
      </span>
      <ExternalLink className="h-3 w-3 shrink-0 text-zinc-400" />
    </a>
  );
}

function QueriesTable({ rows }: { rows: QueryRow[] }) {
  return (
    <div className="overflow-hidden rounded-lg border bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <table className="w-full text-xs">
        <thead className="bg-zinc-50 text-left text-[10px] uppercase tracking-wide text-zinc-500 dark:bg-zinc-950">
          <tr>
            <th className="px-3 py-2">검색어</th>
            <th className="px-3 py-2 text-right">클릭</th>
            <th className="px-3 py-2 text-right">노출</th>
            <th className="px-3 py-2 text-right">순위</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t dark:border-zinc-800">
              <td className="px-3 py-2 font-medium">{r.query}</td>
              <td className="px-3 py-2 text-right tabular-nums">{r.clicks}</td>
              <td className="px-3 py-2 text-right tabular-nums text-zinc-600 dark:text-zinc-400">
                {r.impressions}
              </td>
              <td className="px-3 py-2 text-right tabular-nums text-zinc-600 dark:text-zinc-400">
                {r.position.toFixed(1)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ImprovementsTable({ rows }: { rows: PageRow[] }) {
  if (rows.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-zinc-300 bg-white px-3 py-6 text-center text-xs text-zinc-400 dark:border-zinc-700 dark:bg-zinc-900">
        아직 충분한 데이터가 없어요.
      </div>
    );
  }
  return (
    <div className="overflow-hidden rounded-lg border bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <table className="w-full text-xs">
        <thead className="bg-zinc-50 text-left text-[10px] uppercase tracking-wide text-zinc-500 dark:bg-zinc-950">
          <tr>
            <th className="px-3 py-2">제목 / URL</th>
            <th className="px-3 py-2 text-right">노출</th>
            <th className="px-3 py-2 text-right">CTR</th>
            <th className="px-3 py-2 text-right">순위</th>
            <th className="px-3 py-2">제안</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t dark:border-zinc-800">
              <td className="px-3 py-2">
                <PageCell row={r} />
              </td>
              <td className="px-3 py-2 text-right tabular-nums">{r.impressions}</td>
              <td className="px-3 py-2 text-right tabular-nums text-amber-600">
                {(r.ctr * 100).toFixed(1)}%
              </td>
              <td className="px-3 py-2 text-right tabular-nums">{r.position.toFixed(1)}</td>
              <td className="px-3 py-2 text-zinc-600 dark:text-zinc-400">
                {r.position <= 3
                  ? "제목·메타 설명을 검색어와 더 맞추기"
                  : r.position <= 10
                  ? "본문 첫 30%에 검색 의도 보강"
                  : "내부 링크·관련 글 묶음 추가"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function KeywordOpportunities({ rows }: { rows: QueryRow[] }) {
  if (rows.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-zinc-300 bg-white px-3 py-6 text-center text-xs text-zinc-400 dark:border-zinc-700 dark:bg-zinc-900">
        보강할 검색어 후보가 아직 없습니다.
      </div>
    );
  }
  return (
    <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
      {rows.map((row) => (
        <div key={row.query} className="rounded-lg border bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="text-sm font-medium">{row.query}</div>
          <div className="mt-1 text-xs text-zinc-500">
            노출 {row.impressions} · 클릭 {row.clicks} · 순위 {row.position.toFixed(1)}
          </div>
          <p className="mt-2 text-xs text-zinc-600 dark:text-zinc-400">
            {row.position <= 10
              ? "기존 글에 이 검색어의 정의·비교·예시 문단을 추가하세요."
              : "별도 신규 글 후보로 분리하는 편이 좋습니다."}
          </p>
        </div>
      ))}
    </div>
  );
}

const CANDIDATES_PER_PAGE = 15;

function RefreshCandidatesTable({
  rows,
  page,
  onPageChange,
  queuedPages,
  activePages,
  queuingPage,
  onQueue,
}: {
  rows: RefreshCandidate[];
  page: number;
  onPageChange: (page: number) => void;
  queuedPages: Set<string>;
  activePages: Set<string>;
  queuingPage: string | null;
  onQueue: (row: RefreshCandidate) => void;
}) {
  if (rows.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-zinc-300 bg-white px-3 py-6 text-center text-xs text-zinc-400 dark:border-zinc-700 dark:bg-zinc-900">
        업데이트 후보가 아직 없습니다.
      </div>
    );
  }
  const totalPages = Math.max(1, Math.ceil(rows.length / CANDIDATES_PER_PAGE));
  // rows가 줄어 현재 페이지가 범위를 벗어나면 마지막 페이지로 보정.
  const current = Math.min(Math.max(1, page), totalPages);
  const start = (current - 1) * CANDIDATES_PER_PAGE;
  const pageRows = rows.slice(start, start + CANDIDATES_PER_PAGE);
  return (
    <div>
      <div className="overflow-hidden rounded-lg border bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <table className="w-full text-xs">
          <thead className="bg-zinc-50 text-left text-[10px] uppercase tracking-wide text-zinc-500 dark:bg-zinc-950">
            <tr>
              <th className="px-3 py-2">페이지</th>
              <th className="px-3 py-2 text-right">노출</th>
              <th className="px-3 py-2 text-right">CTR</th>
              <th className="px-3 py-2 text-right">변화</th>
              <th className="px-3 py-2 text-right">순위</th>
              <th className="px-3 py-2">리라이트 효과</th>
              <th className="px-3 py-2">이유</th>
              <th className="px-3 py-2 text-right">작업</th>
            </tr>
          </thead>
          <tbody>
            {pageRows.map((row) => (
              <tr key={row.page} className="border-t dark:border-zinc-800">
                <td className="px-3 py-2">
                  <a href={row.page} target="_blank" rel="noreferrer" className="line-clamp-1 max-w-[420px] font-medium hover:underline">
                    {row.page.replace(/^https?:\/\/[^/]+/, "") || row.page}
                  </a>
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{row.impressions}</td>
                <td className="px-3 py-2 text-right tabular-nums">{(row.ctr * 100).toFixed(1)}%</td>
                <td className="px-3 py-2 text-right">
                  <CtrDelta current={row.ctr} baseline={row.baselineCtr} completed={row.completedCount} />
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{row.position.toFixed(1)}</td>
                <td className="px-3 py-2">
                  <RewriteEffectBadge verdict={row.effectVerdict} label={row.effectLabel} />
                </td>
                <td className="px-3 py-2 text-zinc-600 dark:text-zinc-400">{row.reasons.join(" · ") || "—"}</td>
                <td className="px-3 py-2 text-right">
                  <RefreshCandidateAction
                    row={row}
                    isActive={activePages.has(row.page)}
                    justQueued={queuedPages.has(row.page)}
                    busy={queuingPage === row.page}
                    disabled={queuingPage !== null}
                    onQueue={onQueue}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {totalPages > 1 && (
        <Pagination page={current} totalPages={totalPages} onPageChange={onPageChange} />
      )}
    </div>
  );
}

// 리라이트(자동 수정) +21일 효과 판정 배지.
function RewriteEffectBadge({
  verdict,
  label,
}: {
  verdict: RefreshCandidate["effectVerdict"];
  label: string | null;
}) {
  if (!verdict) return <span className="text-zinc-300 dark:text-zinc-600">—</span>;
  // 상승=빨강, 하락=파랑 (블로그 전반의 CTR 변화 색상 규칙과 일치).
  const styles: Record<NonNullable<RefreshCandidate["effectVerdict"]>, string> = {
    improved: "text-red-600 dark:text-red-400",
    declined: "text-blue-600 dark:text-blue-400",
    flat: "text-zinc-500",
    pending: "text-zinc-400",
    insufficient: "text-zinc-400",
  };
  const icon = verdict === "improved" ? "▲ " : verdict === "declined" ? "▼ " : "";
  return <span className={`text-[11px] ${styles[verdict]}`}>{icon}{label ?? verdict}</span>;
}

// 업데이트 전 baseline CTR 대비 현재 CTR 변화.
// 상승=빨강, 하락=파랑 (요청 사양). 완료 이력이 없거나 baseline이 없으면 표시 안 함.
function CtrDelta({
  current,
  baseline,
  completed,
}: {
  current: number;
  baseline: number | null;
  completed: number;
}) {
  if (completed === 0 || baseline === null) {
    return <span className="text-zinc-300 dark:text-zinc-600">—</span>;
  }
  const deltaPoints = (current - baseline) * 100; // 퍼센트포인트
  const rounded = Math.round(deltaPoints * 10) / 10;
  if (rounded === 0) {
    return <span className="tabular-nums text-zinc-400">±0.0%p</span>;
  }
  const up = rounded > 0;
  return (
    <span
      className={`tabular-nums font-medium ${up ? "text-red-600 dark:text-red-400" : "text-blue-600 dark:text-blue-400"}`}
      title={`업데이트 전 CTR ${(baseline * 100).toFixed(1)}% → 현재 ${(current * 100).toFixed(1)}%`}
    >
      {up ? "▲" : "▼"} {Math.abs(rounded).toFixed(1)}%p
    </span>
  );
}

function Pagination({
  page,
  totalPages,
  onPageChange,
}: {
  page: number;
  totalPages: number;
  onPageChange: (page: number) => void;
}) {
  // 현재 페이지 주변 위주로 번호 노출 (최대 7개 윈도우).
  const windowSize = 7;
  let from = Math.max(1, page - Math.floor(windowSize / 2));
  const to = Math.min(totalPages, from + windowSize - 1);
  from = Math.max(1, to - windowSize + 1);
  const nums: number[] = [];
  for (let i = from; i <= to; i++) nums.push(i);
  return (
    <div className="mt-3 flex items-center justify-center gap-1 text-xs">
      <button
        onClick={() => onPageChange(page - 1)}
        disabled={page <= 1}
        className="rounded-md border border-zinc-300 px-2 py-1 disabled:opacity-40 hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
      >
        이전
      </button>
      {from > 1 && <span className="px-1 text-zinc-400">…</span>}
      {nums.map((n) => (
        <button
          key={n}
          onClick={() => onPageChange(n)}
          className={`min-w-[28px] rounded-md border px-2 py-1 tabular-nums ${
            n === page
              ? "border-black bg-black text-white dark:border-white dark:bg-white dark:text-black"
              : "border-zinc-300 hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
          }`}
        >
          {n}
        </button>
      ))}
      {to < totalPages && <span className="px-1 text-zinc-400">…</span>}
      <button
        onClick={() => onPageChange(page + 1)}
        disabled={page >= totalPages}
        className="rounded-md border border-zinc-300 px-2 py-1 disabled:opacity-40 hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
      >
        다음
      </button>
    </div>
  );
}

function RefreshCandidateAction({
  row,
  isActive,
  justQueued,
  busy,
  disabled,
  onQueue,
}: {
  row: RefreshCandidate;
  isActive: boolean;
  justQueued: boolean;
  busy: boolean;
  disabled: boolean;
  onQueue: (row: RefreshCandidate) => void;
}) {
  // 완료 이력(completedCount)이 1회 이상이면 활성 작업 여부와 무관하게 완료 UI를 보여준다.
  // (기존 발행글과 동일한 'N회 업데이트 / 재업데이트' 형식 — '등록됨'으로 멈춰 보이지 않게.)
  const isDone = row.completedCount > 0;
  // 완료 이력이 없는데 방금 등록했거나 활성 작업이 있으면 '등록됨'(진행 중).
  const isQueued = justQueued || isActive;

  if (isDone) {
    // 완료된 글: 왼쪽에 "N회 업데이트" 문구, 오른쪽에 재업데이트 버튼.
    return (
      <div className="flex items-center justify-end gap-2">
        <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
          ✓ {row.completedCount}회 업데이트
        </span>
        <button
          onClick={() => onQueue(row)}
          disabled={disabled || isQueued}
          className="rounded-md border border-blue-300 px-2 py-1 text-[11px] font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50 dark:border-blue-800 dark:text-blue-300 dark:hover:bg-blue-950"
          title="다시 업데이트가 필요하면 큐에 재등록합니다"
        >
          {isQueued ? "등록됨" : busy ? "등록 중" : "재업데이트"}
        </button>
      </div>
    );
  }

  return (
    <button
      onClick={() => onQueue(row)}
      disabled={disabled || isQueued}
      className="rounded-md bg-blue-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-blue-700 disabled:opacity-50"
    >
      {isQueued ? "등록됨" : busy ? "등록 중" : "업데이트 큐"}
    </button>
  );
}

const AUDIT_VERDICT_META: Record<
  AuditRow["verdict"],
  { label: string; cls: string }
> = {
  prune: { label: "정리 후보", cls: "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300" },
  improve: { label: "개선", cls: "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300" },
  watch: { label: "관찰", cls: "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300" },
  healthy: { label: "양호", cls: "bg-emerald-100 text-emerald-700" },
  too_new: { label: "신규", cls: "bg-blue-100 text-blue-700" },
};

const AUDIT_PER_PAGE = 15;

function ContentAuditPanel({
  rows,
  summary,
  loaded,
  loading,
  onQueue,
  queuingPage,
  queuedPages,
  activePages,
}: {
  rows: AuditRow[];
  summary: AuditSummary | null;
  loaded: boolean;
  loading: boolean;
  onQueue: (row: AuditRow) => void;
  queuingPage: string | null;
  queuedPages: Set<string>;
  activePages: Set<string>;
}) {
  const [page, setPage] = useState(1);
  if (!loaded) {
    return (
      <div className="rounded-lg border border-dashed border-zinc-300 bg-white px-3 py-6 text-center text-xs text-zinc-400 dark:border-zinc-700 dark:bg-zinc-900">
        {loading
          ? "GSC 90일 성과를 분석 중입니다..."
          : "‘분석 실행’을 누르면 발행글의 90일 성과로 저성과 글을 찾아 정리 권장을 제시합니다."}
      </div>
    );
  }
  const totalPages = Math.max(1, Math.ceil(rows.length / AUDIT_PER_PAGE));
  const current = Math.min(Math.max(1, page), totalPages);
  const pageRows = rows.slice((current - 1) * AUDIT_PER_PAGE, current * AUDIT_PER_PAGE);
  return (
    <div>
      {summary && (
        <div className="mb-3 flex flex-wrap gap-2 text-[11px]">
          <span className="rounded-md bg-zinc-100 px-2 py-1 dark:bg-zinc-800">전체 {summary.total}개</span>
          <span className="rounded-md bg-red-100 px-2 py-1 text-red-700 dark:bg-red-950 dark:text-red-300">정리 후보 {summary.prune}</span>
          <span className="rounded-md bg-amber-100 px-2 py-1 text-amber-700 dark:bg-amber-950 dark:text-amber-300">개선 {summary.improve}</span>
          <span className="rounded-md bg-zinc-100 px-2 py-1 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">관찰 {summary.watch}</span>
          <span className="rounded-md bg-emerald-100 px-2 py-1 text-emerald-700">양호 {summary.healthy}</span>
          <span className="rounded-md bg-blue-100 px-2 py-1 text-blue-700">신규(유보) {summary.too_new}</span>
        </div>
      )}
      {rows.length === 0 ? (
        <div className="rounded-lg border border-dashed border-zinc-300 bg-white px-3 py-6 text-center text-xs text-zinc-400 dark:border-zinc-700 dark:bg-zinc-900">
          정리·개선이 필요한 글이 없습니다. 👍
        </div>
      ) : (
        <>
          <div className="overflow-hidden rounded-lg border bg-white dark:border-zinc-800 dark:bg-zinc-900">
            <table className="w-full text-xs">
              <thead className="bg-zinc-50 text-left text-[10px] uppercase tracking-wide text-zinc-500 dark:bg-zinc-950">
                <tr>
                  <th className="px-3 py-2">판정</th>
                  <th className="px-3 py-2">제목 / URL</th>
                  <th className="px-3 py-2 text-right">노출</th>
                  <th className="px-3 py-2 text-right">CTR</th>
                  <th className="px-3 py-2 text-right">순위</th>
                  <th className="px-3 py-2">권장 조치</th>
                  <th className="px-3 py-2 text-right">작업</th>
                </tr>
              </thead>
              <tbody>
                {pageRows.map((row) => {
                  const meta = AUDIT_VERDICT_META[row.verdict];
                  const slug = row.url.replace(/^https?:\/\/[^/]+/, "") || row.url;
                  const queued = queuedPages.has(row.url) || activePages.has(row.url);
                  const canQueue = row.verdict === "improve" || row.verdict === "watch";
                  return (
                    <tr key={row.url} className="border-t align-top dark:border-zinc-800">
                      <td className="px-3 py-2">
                        <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${meta.cls}`}>{meta.label}</span>
                      </td>
                      <td className="px-3 py-2">
                        <a href={row.url} target="_blank" rel="noreferrer" className="line-clamp-1 max-w-[320px] font-medium text-blue-600 hover:underline">
                          {row.title ?? slug}
                        </a>
                        <div className="text-[10px] text-zinc-400">{row.reason}</div>
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">{row.impressions}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{(row.ctr * 100).toFixed(1)}%</td>
                      <td className="px-3 py-2 text-right tabular-nums">{row.position > 0 ? row.position.toFixed(1) : "—"}</td>
                      <td className="px-3 py-2 text-zinc-600 dark:text-zinc-400">{row.recommendation}</td>
                      <td className="px-3 py-2 text-right">
                        {canQueue ? (
                          <button
                            onClick={() => onQueue(row)}
                            disabled={queuingPage !== null || queued}
                            className="rounded-md bg-blue-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                          >
                            {queued ? "등록됨" : queuingPage === row.url ? "등록 중" : "리라이트 큐"}
                          </button>
                        ) : (
                          <span className="text-[10px] text-zinc-400">{row.verdict === "prune" ? "통합/삭제 검토" : "—"}</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {totalPages > 1 && <Pagination page={current} totalPages={totalPages} onPageChange={setPage} />}
        </>
      )}
    </div>
  );
}

function RewriteTasksPanel({
  tasks,
  suggestingIds,
  applyBusyId,
  applyBusyAction,
  bulkSuggesting,
  bulkApplying,
  onSuggest,
  onApply,
  onDelete,
  onCancel,
  onRetry,
}: {
  tasks: RefreshTask[];
  suggestingIds: Set<number>;
  applyBusyId: number | null;
  applyBusyAction: "apply" | "done" | null;
  bulkSuggesting: boolean;
  bulkApplying: boolean;
  onSuggest: (task: RefreshTask) => void;
  onApply: (task: RefreshTask) => void;
  onDelete: (task: RefreshTask) => void;
  onCancel: (task: RefreshTask) => void;
  onRetry: (task: RefreshTask) => void;
}) {
  if (tasks.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-zinc-300 bg-white px-3 py-6 text-center text-xs text-zinc-400 dark:border-zinc-700 dark:bg-zinc-900">
        위 &lsquo;GSC 리프레시 큐&rsquo;에서 글을 큐에 등록하면 여기서 개선안 생성·자동 수정을 할 수 있어요.
      </div>
    );
  }
  // 글별 순서를 고정 — 서버가 created_at 오름차순으로 내려주는 순서를 그대로 유지.
  return (
    <div className="space-y-3">
      {tasks.map((task) => (
        <RewriteTaskCard
          key={task.id}
          task={task}
          suggesting={bulkSuggesting || suggestingIds.has(task.id) || ["pending", "running"].includes(task.suggestJob?.status ?? "")}
          applyBusy={applyBusyId === task.id || ["pending", "running"].includes(task.applyOperation?.jobStatus ?? "")}
          applyBusyAction={applyBusyAction}
          applyLocked={bulkApplying || applyBusyId === task.id || ["pending", "running"].includes(task.applyOperation?.jobStatus ?? "") || task.applyOperation?.state === "submitting"}
          onSuggest={onSuggest}
          onApply={onApply}
          onDelete={onDelete}
          onCancel={onCancel}
          onRetry={onRetry}
        />
      ))}
    </div>
  );
}

function RewriteTaskCard({
  task,
  suggesting,
  applyBusy,
  applyBusyAction,
  applyLocked,
  onSuggest,
  onApply,
  onDelete,
  onCancel,
  onRetry,
}: {
  task: RefreshTask;
  suggesting: boolean; // 이 작업의 개선안 생성이 진행 중
  applyBusy: boolean; // 이 작업의 수정 진행/삭제가 진행 중
  applyBusyAction: "apply" | "done" | null;
  applyLocked: boolean; // 다른 작업이 수정/삭제 중이라 전체 직렬 락이 잡힘
  onSuggest: (task: RefreshTask) => void;
  onApply: (task: RefreshTask) => void;
  onDelete: (task: RefreshTask) => void;
  onCancel: (task: RefreshTask) => void;
  onRetry: (task: RefreshTask) => void;
}) {
  const [hoverDelete, setHoverDelete] = useState(false);
  const slug = task.page.replace(/^https?:\/\/[^/]+/, "") || task.page;
  const hasSuggestion = Boolean(task.suggested_title);
  const isDone = task.status === "done";
  const operationMessage = task.applyOperation?.progress?.message ?? task.suggestJob?.progress?.message;
  const operationError = task.applyOperation?.error ?? task.suggestJob?.error;
  const operationActive = [task.applyOperation?.jobStatus, task.suggestJob?.status]
    .some((status) => status === "pending" || status === "running");
  // 완료된 작업에는 재시도/취소가 필요 없다. 과거 suggest/apply job의 실패·취소 이력이
  // 남아 있어도 완료 후에는 액션 버튼을 노출하지 않는다.
  const operationRetryable = !isDone && !operationActive && (
    task.applyOperation?.jobStatus === "failed" || task.applyOperation?.jobStatus === "cancelled" ||
    task.suggestJob?.status === "failed" || task.suggestJob?.status === "cancelled"
  );
  let applyError: string | null = null;
  if (task.apply_result) {
    try {
      const parsed = JSON.parse(task.apply_result) as { error?: string };
      if (parsed.error) applyError = parsed.error;
    } catch {
      // ignore
    }
  }
  return (
    <div className={`rounded-lg border bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900 ${isDone ? "opacity-70" : ""}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <a href={task.page} target="_blank" rel="noreferrer" className="line-clamp-1 text-sm font-medium text-blue-600 hover:underline">
            {slug}
          </a>
          <div className="mt-0.5 text-xs text-zinc-500">
            노출 {task.impressions} · CTR {(task.ctr * 100).toFixed(1)}% · 순위 {task.position.toFixed(1)} · <StatusText status={task.status} />
          </div>
        </div>
        <div className="flex shrink-0 gap-1.5">
          {operationActive && (
            <button onClick={() => onCancel(task)} className="rounded-md border border-amber-300 px-2 py-1 text-[11px] font-medium text-amber-700 dark:border-amber-900 dark:text-amber-300">
              취소
            </button>
          )}
          {operationRetryable && (
            <button onClick={() => onRetry(task)} className="rounded-md border border-purple-300 px-2 py-1 text-[11px] font-medium text-purple-700 dark:border-purple-900 dark:text-purple-300">
              재시도
            </button>
          )}
          {/* 완료된 작업에는 개선안 재생성·수정 진행 버튼을 노출하지 않는다(삭제만 가능). */}
          {!isDone && (
            <>
              <button
                onClick={() => onSuggest(task)}
                disabled={suggesting}
                className="rounded-md border border-zinc-300 px-2 py-1 text-[11px] font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
              >
                {suggesting ? "생성 중..." : hasSuggestion ? "개선안 재생성" : "개선안 생성"}
              </button>
              <button
                onClick={() => onApply(task)}
                disabled={applyLocked || suggesting || !hasSuggestion}
                className="rounded-md bg-blue-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                title={hasSuggestion ? "티스토리 글의 제목·도입부를 자동으로 수정 (한 번에 하나씩)" : "먼저 개선안을 생성하세요"}
              >
                {applyBusy ? (applyBusyAction === "apply" ? "등록 중..." : "수정 대기/진행") : "수정 진행"}
              </button>
            </>
          )}
          <button
            onClick={() => onDelete(task)}
            onMouseEnter={() => setHoverDelete(true)}
            onMouseLeave={() => setHoverDelete(false)}
            disabled={applyBusy || applyLocked}
            className={`rounded-md border px-2 py-1 text-[11px] font-medium disabled:opacity-50 ${
              hoverDelete
                ? "border-red-300 text-red-700 hover:bg-red-50 dark:border-red-800 dark:text-red-300 dark:hover:bg-red-950"
                : "border-emerald-300 text-emerald-700 dark:border-emerald-800 dark:text-emerald-300"
            }`}
            title="이 작업을 목록에서 삭제합니다"
          >
            {applyBusy && applyBusyAction === "done"
              ? "삭제 중..."
              : hoverDelete
              ? "삭제"
              : isDone
              ? "완료"
              : "대기중"}
          </button>
        </div>
      </div>

      {hasSuggestion && (
        <div className="mt-3 space-y-2 rounded-md bg-zinc-50 p-3 text-xs dark:bg-zinc-950">
          {task.suggested_diagnosis && <Field label="진단" value={task.suggested_diagnosis} />}
          <Field label="제안 제목" value={task.suggested_title} mono />
          {task.suggested_meta && <Field label="메타 설명" value={task.suggested_meta} />}
          {task.suggested_intro && <Field label="도입부 교체안" value={task.suggested_intro} />}
        </div>
      )}

      {operationMessage && (
        <div className="mt-2 text-[11px] text-blue-600 dark:text-blue-300">
          {operationMessage}
        </div>
      )}

      {!isDone && operationError && (
        <div className="mt-2 rounded-md border border-red-200 bg-red-50 p-2 text-[11px] text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
          작업 실패: {operationError}
        </div>
      )}

      {!isDone && applyError && (
        <div className="mt-2 rounded-md border border-red-200 bg-red-50 p-2 text-[11px] text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
          마지막 자동 수정 실패: {applyError}
        </div>
      )}
      {isDone && task.applied_at && !applyError && (
        <div className="mt-2 text-[11px] text-emerald-600 dark:text-emerald-400">
          ✓ 자동 수정 적용됨 ({new Date(task.applied_at).toLocaleString()})
        </div>
      )}
    </div>
  );
}

function Field({ label, value, mono }: { label: string; value: string | null; mono?: boolean }) {
  if (!value) return null;
  return (
    <div>
      <div className="text-[10px] font-semibold uppercase tracking-wide text-zinc-400">{label}</div>
      <p className={`mt-0.5 whitespace-pre-wrap text-zinc-700 dark:text-zinc-300 ${mono ? "font-medium" : ""}`}>{value}</p>
    </div>
  );
}

function StatusText({ status }: { status: string }) {
  const map: Record<string, string> = {
    queued: "대기",
    in_progress: "진행 중",
    done: "완료",
    snoozed: "보류",
  };
  return <span>{map[status] ?? status}</span>;
}

function EmptyHint({ days }: { days: number }) {
  return (
    <div className="mt-2 rounded-lg border border-dashed border-zinc-300 bg-white px-3 py-6 text-center text-xs text-zinc-400 dark:border-zinc-700 dark:bg-zinc-900">
      최근 {days}일 데이터가 비어있어요. 글 발행 후 보통 2~3일 뒤부터 노출 시작.
    </div>
  );
}

function improvementCandidates(pages: PageRow[]): PageRow[] {
  // 노출 50 이상 + CTR 2% 미만 = 개선 후보
  return pages
    .filter((p) => p.impressions >= 50 && p.ctr < 0.02)
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 10);
}

function keywordOpportunities(rows: QueryRow[]): QueryRow[] {
  return rows
    .filter((row) => row.impressions >= 30 && (row.ctr < 0.03 || row.position > 8))
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 8);
}
