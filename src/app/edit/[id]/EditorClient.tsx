"use client";

import {
  useDeferredValue,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, LinkIcon, Save, Send, Sparkles } from "lucide-react";
import {
  ThumbnailSection,
  ThumbnailLightbox,
} from "@/components/ThumbnailGallery";
import {
  type ThumbnailCandidate,
  type SlotKey,
  type SlotState,
  SLOT_DEFAULTS,
} from "@/lib/thumbnails-types";
import { parseSSE } from "@/lib/sse";
import { type LinkCandidate } from "@/lib/content-analysis";
import { buildPublishPreviewHtml, publishHardBlocks, publishPlanChecks, type PublishPlanCheck } from "@/lib/publish-plan";
import { fetchJson, poll } from "@/lib/client-api";
import { registerHistorySaveGuard } from "@/lib/history-save-guard";

interface DraftFull {
  id: number;
  topic_id: number;
  title: string;
  body_md: string;
  tags: string;
  meta_description: string;
  tistory_category: string;
  selected_thumbnail_key: string | null;
  auto_saved_at: string | null;
  topic_title: string;
  keyword: string | null;
  topic_category: string;
  topic_status: string;
  revision: number;
  updated_at: string | null;
  content_policy_version: string | null;
  generation_model_id: string | null;
  evidence_bundle: string | null;
  collection_errors: string | null;
  claim_audit: string | null;
  quality_state: "BLOCK" | "PASSED" | "PASSED_WITH_WARNINGS" | "RESEARCH_REQUIRED" | "REJECTED" | null;
  quality_reasons: string | null;
  editorial_policy_version: string | null;
  editorial_context_hash: string | null;
}

interface RepairJobView {
  id: number;
  status: "pending" | "running" | "succeeded" | "failed" | "cancelled";
  progress: { message?: string; detail?: { state?: string } } | null;
  result: { qualityState: string; resultRevision: number; remainingBlocks: string[] } | null;
  error: string | null;
}

interface EditorialReviewView {
  id: number;
  draftRevision: number;
  reviewSequence: number;
  rubricVersion: string;
  modelId: string;
  independenceMode: "independent_model" | "same_model_fresh_context";
  modelIdentity: { status: "same_model" | "different_model" | "unverified" };
  contentHash: string;
  contextHash: string | null;
  scores: Record<"taskCompletion" | "factualDiscipline" | "titleAlignment" | "nonDeveloperFit" | "naturalness" | "structure", number>;
  findings: { code: string; severity: "warn" | "block"; detail: string; location?: string }[];
  verdict: "PASS" | "REPAIRABLE" | "RESEARCH_REQUIRED" | "REJECTED";
  confidence: number;
  validationError: string | null;
  reviewedAt: string;
}

interface EditorialJobView {
  id: number;
  status: "pending" | "running" | "succeeded" | "failed" | "cancelled";
  progress: { message?: string; detail?: { verdict?: string } } | null;
  result: { verdict: string; confidence: number; resultRevision: number; repairOutcome: string | null } | null;
  error: string | null;
}

interface EditorialDetail {
  snapshot?: {
    draftId: number; revision: number; contentHash: string; contextHash: string | null;
    title: string; metaDescription: string; bodyMd: string;
  };
  current: EditorialReviewView | null;
  reviews?: EditorialReviewView[];
  repair: { outcome: string; reasons: string[] } | null;
  job: EditorialJobView | null;
}

type SaveStatus = "clean" | "dirty" | "saving" | "saved" | "error" | "conflict";

interface DraftVersionRow {
  id: number;
  title: string | null;
  saved_at: string;
  source: "auto" | "manual";
}

export function EditorClient({ id }: { id: string }) {
  const router = useRouter();
  const [draft, setDraft] = useState<DraftFull | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("clean");
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveCycle, setSaveCycle] = useState(0);
  const [publishing, setPublishing] = useState(false);
  const [slots, setSlots] = useState<SlotState[] | null>(null);
  const [adPreviewState, setAdPreviewState] = useState<"loading" | "enabled" | "disabled" | "unknown" | "error">("loading");
  const [thumbLoading, setThumbLoading] = useState(false);
  const [thumbError, setThumbError] = useState<string | null>(null);
  const [zoomTarget, setZoomTarget] = useState<ThumbnailCandidate | null>(null);
  const [links, setLinks] = useState<LinkCandidate[]>([]);
  const [versions, setVersions] = useState<DraftVersionRow[]>([]);
  const [assistLoading, setAssistLoading] = useState<string | null>(null);
  const [assistResult, setAssistResult] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const lifecycleRef = useRef<AbortController | null>(null);
  const [repairJob, setRepairJob] = useState<RepairJobView | null>(null);
  const [editorial, setEditorial] = useState<EditorialDetail | null>(null);
  const [editorialLoadError, setEditorialLoadError] = useState<string | null>(null);
  const [editorialInvalidated, setEditorialInvalidated] = useState(false);
  const [refreshTaskId, setRefreshTaskId] = useState<number | null>(null);
  const [refreshTaskMessage, setRefreshTaskMessage] = useState<string | null>(null);
  const [refreshTaskUpdating, setRefreshTaskUpdating] = useState<string | null>(null);
  const thumbAbortRef = useRef<AbortController | null>(null);
  const assistAbortRef = useRef<AbortController | null>(null);
  const navigationPendingRef = useRef(false);
  const editorPathRef = useRef("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const loadedRef = useRef(false);
  const revisionRef = useRef(0);
  const lastSavedContentRef = useRef("");
  const draftRef = useRef<DraftFull | null>(null);
  const saveInFlightRef = useRef<Promise<boolean> | null>(null);
  const thumbnailAcknowledgementRef = useRef<Promise<void> | null>(null);
  const saveAbortRef = useRef<AbortController | null>(null);
  const saveStatusRef = useRef<SaveStatus>("clean");
  draftRef.current = draft;
  saveStatusRef.current = saveStatus;
  const previewBody = useDeferredValue(draft?.body_md ?? "");
  // Shared placement, not a reproduction of the remote skin or live ad rendering.
  const previewHtml = useMemo(
    () => buildPublishPreviewHtml(previewBody, draft?.meta_description ?? null, {
      slots: slots ?? [],
      selectedThumbnailKey: draft?.selected_thumbnail_key ?? null,
      adsenseEnabled: adPreviewState === "enabled",
    }),
    [previewBody, draft?.meta_description, draft?.selected_thumbnail_key, slots, adPreviewState]
  );
  const qualityChecks = useMemo(
    () => draft ? publishPlanChecks(draft) : [],
    [draft]
  );
  const hardBlocks = publishHardBlocks(qualityChecks);
  const qualityBlocks = hardBlocks.length;
  const qualityWarnings = qualityChecks.filter((check) => check.level !== "ok" && !hardBlocks.includes(check)).length;
  const allowedStatus = draft?.topic_status === "review" || draft?.topic_status === "ready";
  const canMoveToReady = allowedStatus && qualityBlocks === 0;
  const publishExplanation = !allowedStatus
    ? "검수 또는 발행대기 상태에서만 전환할 수 있습니다."
    : hardBlocks.length
      ? hardBlocks.map((check) => `${check.label}: ${check.detail}`).join(" · ")
      : `필수 조건 충족 · 권고 ${qualityWarnings}개 확인 · 최종 검증은 서버에서 진행합니다.`;

  const editorialCurrent = !editorialInvalidated && Boolean(draft && editorial?.snapshot &&
      editorial.snapshot.draftId === draft.id &&
      JSON.stringify([editorial.snapshot.title, editorial.snapshot.metaDescription, editorial.snapshot.bodyMd]) === editorialContent(draft))
    && Boolean(editorial?.current)
    && Boolean(editorial?.current?.contextHash)
    && editorial?.current?.contextHash === draft?.editorial_context_hash
    && editorial?.current?.contextHash === editorial?.snapshot?.contextHash
    && editorial?.current?.contentHash === editorial?.snapshot?.contentHash
    && (!editorial?.reviews?.length || editorial.reviews[0].id === editorial.current?.id);
  const editorialStatus = describeEditorialStatus(editorial, editorialCurrent, editorialLoadError);

  useEffect(() => {
    const taskId = Number(new URLSearchParams(window.location.search).get("refreshTask"));
    if (Number.isInteger(taskId) && taskId > 0) setRefreshTaskId(taskId);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const loadAbort = new AbortController();
    lifecycleRef.current = loadAbort;
    navigationPendingRef.current = false;
    editorPathRef.current = window.location.pathname;
    setLeaving(false);
    loadedRef.current = false;
    setDraft(null);
    setLoadError(null);
    setSaveStatus("clean");
    setSlots(null);
    setAdPreviewState("loading");
    setEditorial(null);
    setEditorialLoadError(null);
    setEditorialInvalidated(false);
    setRepairJob(null);
    setActionMessage(null);
    setAssistResult(null);
    fetch(`/api/drafts/${id}`, { signal: loadAbort.signal })
      .then(async (r) => {
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.message ?? data.error ?? `HTTP ${r.status}`);
        return data as DraftFull;
      })
      .then((loaded: DraftFull) => {
        if (!cancelled) {
          // Legacy rows may contain nulls; use the same local values for the form and save baseline.
          const d: DraftFull = {
            ...loaded,
            title: loaded.title ?? "",
            body_md: loaded.body_md ?? "",
            meta_description: loaded.meta_description ?? "",
            tags: loaded.tags ?? "",
            tistory_category: loaded.tistory_category ?? "",
          };
          revisionRef.current = d.revision;
          lastSavedContentRef.current = serializeDraft(d);
          setDraft(d);
          setSavedAt(parseDbDate(d.auto_saved_at ?? d.updated_at));
          loadedRef.current = true;
        }
      })
      .catch((err) => {
        if (!cancelled && !(err instanceof Error && err.name === "AbortError")) {
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      });
    // Read only the enablement flag; never load live ads or probe paid health APIs.
    fetchJson<{ adsenseEnabled?: unknown }>("/api/settings", { signal: loadAbort.signal, cache: "no-store" })
      .then((settings) => {
        if (!cancelled) setAdPreviewState(typeof settings.adsenseEnabled === "boolean"
          ? settings.adsenseEnabled ? "enabled" : "disabled" : "unknown");
      })
      .catch(() => { if (!cancelled) setAdPreviewState("error"); });

    // 캐시된 썸네일이 있으면 자동 로드 (페이지 새로고침·재방문 시 유지)
    fetchJson<{ slots: SlotState[] | null }>(`/api/drafts/${id}/thumbnails`, { signal: loadAbort.signal })
      .then((data: { slots: SlotState[] | null }) => {
        if (!cancelled && data.slots && data.slots.length > 0) {
          // Keep raw generation state; preview/gallery derive eligibility from the current body.
          // A late initial GET must not overwrite an in-progress regeneration.
          setSlots((current) => current ?? data.slots!.map((slot) => slot.status === "pending"
            ? { ...slot, status: "failed", error: "진행 상태를 확인할 수 없습니다. 다시 생성해주세요." }
            : slot));
        }
      })
      .catch((err) => { if (!cancelled) setThumbError(String(err)); });

    fetch(`/api/drafts/${id}/links`, { signal: loadAbort.signal })
      .then((r) => r.json())
      .then((data: { candidates?: LinkCandidate[] }) => {
        if (!cancelled) setLinks(data.candidates ?? []);
      })
      .catch(() => {});

    fetch(`/api/drafts/${id}/versions`, { signal: loadAbort.signal })
      .then((r) => r.json())
      .then((data: { versions?: DraftVersionRow[] }) => {
        if (!cancelled) setVersions(data.versions ?? []);
      })
      .catch(() => {});

    fetchJson<EditorialDetail>(`/api/drafts/${id}/editorial`, { signal: loadAbort.signal })
      .then((data: EditorialDetail) => {
        if (cancelled) return;
        const snapshot = data?.snapshot;
        if (!data || typeof data !== "object" || !("current" in data) || !("repair" in data) || !("job" in data) ||
            !snapshot || snapshot.draftId !== Number(id) || !Number.isInteger(snapshot.revision) ||
            !/^[a-f0-9]{64}$/.test(snapshot.contentHash) ||
            typeof snapshot.title !== "string" || typeof snapshot.metaDescription !== "string" || typeof snapshot.bodyMd !== "string") {
          throw new Error("편집 평가 조회 응답 형식이 올바르지 않습니다.");
        }
        setEditorial(data);
        if (data.job && ["pending", "running"].includes(data.job.status)) void pollEditorial(data.job.id);
      })
      .catch((err) => {
        if (!cancelled) {
          setEditorialLoadError(String(err));
          setActionMessage(`편집 평가 조회 실패: ${String(err)}`);
        }
      });

    fetchJson<{ job?: RepairJobView | null }>(`/api/drafts/${id}/repair`, { signal: loadAbort.signal })
      .then((data: { job?: RepairJobView | null }) => {
        if (cancelled || !data.job) return;
        setRepairJob(data.job);
        if (data.job.status === "pending" || data.job.status === "running") void pollRepair(data.job.id);
      })
      .catch((err) => { if (!cancelled) setActionMessage(`수리 조회 실패: ${String(err)}`); });

    return () => {
      cancelled = true;
      loadAbort.abort();
      saveAbortRef.current?.abort();
      thumbAbortRef.current?.abort();
      assistAbortRef.current?.abort();
    };
  }, [id]);

  async function updateRefreshTaskStatus(status: string) {
    if (!refreshTaskId || refreshTaskUpdating) return;
    setRefreshTaskUpdating(status);
    setRefreshTaskMessage(null);
    try {
      const res = await fetch("/api/gsc/refresh-tasks", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: refreshTaskId, status }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setRefreshTaskMessage(`업데이트 큐 상태를 ${refreshTaskStatusLabel(status)}로 변경했습니다.`);
    } catch (err) {
      alert(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshTaskUpdating(null);
    }
  }

  async function loadVersions(cancelled = false) {
    const res = await fetch(`/api/drafts/${id}/versions`);
    const data = (await res.json()) as { versions?: DraftVersionRow[] };
    if (!cancelled) setVersions(data.versions ?? []);
  }

  const autosaveDraft = useEffectEvent((payload: DraftFull) => {
    if (
      saveStatusRef.current === "conflict" ||
      saveStatusRef.current === "error" ||
      saveInFlightRef.current
    ) return;
    void persistDraft(payload, true, false);
  });

  useEffect(() => {
    if (!draft || !loadedRef.current) return;
    if (saveStatusRef.current === "conflict" || saveStatusRef.current === "error") return;
    const serialized = serializeDraft(draft);
    if (serialized === lastSavedContentRef.current) return;
    setSaveStatus("dirty");
    setSaveMessage(null);
    const timer = setTimeout(() => {
      autosaveDraft(draft);
    }, 1500);
    return () => clearTimeout(timer);
  }, [draft, id, saveCycle]);

  const unsafeToLeave = useEffectEvent(() => Boolean(loadedRef.current && draftRef.current && (
    saveInFlightRef.current ||
    serializeDraft(draftRef.current) !== lastSavedContentRef.current ||
    saveStatusRef.current === "error" || saveStatusRef.current === "conflict" ||
    (assistAbortRef.current && !assistAbortRef.current.signal.aborted) ||
    (thumbAbortRef.current && !thumbAbortRef.current.signal.aborted)
  )));

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (unsafeToLeave()) event.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  function beginLeaving() {
    navigationPendingRef.current = true;
    assistAbortRef.current?.abort();
    thumbAbortRef.current?.abort();
    setLeaving(true);
  }

  const saveBeforeHistoryNavigation = useEffectEvent(async (destination: string) => {
    beginLeaving();
    let saved = false;
    try {
      saved = await saveLatest();
      return saved;
    } finally {
      // Same-editor fragment/query traversals do not unmount this component.
      if (!saved || new URL(destination).pathname === editorPathRef.current) {
        navigationPendingRef.current = false;
        setLeaving(false);
      }
    }
  });

  const settleRetainedEditor = useEffectEvent((destination: string) => {
    if (new URL(destination).pathname === editorPathRef.current) {
      navigationPendingRef.current = false;
      setLeaving(false);
    }
  });

  useEffect(() => registerHistorySaveGuard({
    hasPendingChanges: () => unsafeToLeave(),
    save: (destination) => saveBeforeHistoryNavigation(destination),
    onNavigate: (destination) => settleRetainedEditor(destination),
  }), [id]);

  async function persistDraft(payload: DraftFull, autoSave: boolean, snapshot: boolean) {
    while (saveInFlightRef.current || thumbnailAcknowledgementRef.current) {
      if (autoSave) return false;
      if (saveInFlightRef.current && !(await saveInFlightRef.current)) return false;
      if (thumbnailAcknowledgementRef.current) await thumbnailAcknowledgementRef.current;
      payload = draftRef.current ?? payload;
    }

    const serialized = serializeDraft(payload);
    if (!snapshot && serialized === lastSavedContentRef.current &&
        saveStatusRef.current !== "error" && saveStatusRef.current !== "conflict") return true;
    const abort = new AbortController();
    saveAbortRef.current = abort;
    const request = (async () => {
      setSaveStatus("saving");
      setSaveMessage(null);
      try {
        const res = await fetch(`/api/drafts/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          signal: abort.signal,
          body: JSON.stringify({
            title: payload.title,
            body_md: payload.body_md,
            tags: payload.tags,
            meta_description: payload.meta_description,
            tistory_category: payload.tistory_category,
            selected_thumbnail_key: payload.selected_thumbnail_key,
            expectedRevision: revisionRef.current,
            autoSave,
            snapshot,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          message?: string;
          revision?: number;
          updated_at?: string | null;
          auto_saved_at?: string | null;
          snapshot?: unknown;
        };
        if (!res.ok) {
          if (res.status === 409 && data.error === "revision_conflict") {
            setSaveStatus("conflict");
            setSaveMessage("다른 저장이 먼저 반영되었습니다. 새로고침 후 다시 확인해주세요.");
            return false;
          }
          throw new Error(data.message ?? data.error ?? `HTTP ${res.status}`);
        }
        if (!Number.isInteger(data.revision)) throw new Error("저장 응답에 revision이 없습니다.");
        revisionRef.current = data.revision as number;
        lastSavedContentRef.current = serialized;
        const savedDate = parseDbDate(data.auto_saved_at ?? data.updated_at ?? null) ?? new Date();
        setSavedAt(savedDate);
        setDraft((current) =>
          current ? { ...current, revision: data.revision as number } : current
        );
        const stillCurrent = draftRef.current
          ? serializeDraft(draftRef.current) === serialized
          : true;
        setSaveStatus(stillCurrent ? "saved" : "dirty");
        if (data.snapshot) void loadVersions().catch(() => {});
        return true;
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") return false;
        setSaveStatus("error");
        setSaveMessage(err instanceof Error ? err.message : String(err));
        return false;
      }
    })();
    saveInFlightRef.current = request;
    try {
      return await request;
    } finally {
      if (saveInFlightRef.current === request) saveInFlightRef.current = null;
      if (saveAbortRef.current === abort) saveAbortRef.current = null;
      setSaveCycle((value) => value + 1);
    }
  }

  async function save(silent = false, autoSave = false): Promise<boolean> {
    if (!draftRef.current) return false;
    if (!silent) setSaving(true);
    try {
      return await persistDraft(draftRef.current, autoSave, !autoSave);
    } finally {
      setSaving(false);
    }
  }

  async function saveLatest(): Promise<boolean> {
    if (saveInFlightRef.current && !(await saveInFlightRef.current)) return false;
    if (saveStatusRef.current === "conflict") return false;
    while (draftRef.current && (
      serializeDraft(draftRef.current) !== lastSavedContentRef.current || saveStatusRef.current === "error"
    )) {
      if (!(await persistDraft(draftRef.current, false, false))) return false;
      if (draftRef.current && serializeDraft(draftRef.current) === lastSavedContentRef.current) break;
    }
    return Boolean(draftRef.current) && !lifecycleRef.current?.signal.aborted;
  }

  async function goBack() {
    if (navigationPendingRef.current) return;
    beginLeaving();
    if (await saveLatest()) router.push("/");
    else { navigationPendingRef.current = false; setLeaving(false); }
  }

  // "발행" → 발행대기(ready) 상태로 전환. 실제 티스토리 업로드는
  // 메인 페이지의 "예약 발행 실행"이 일괄 처리한다.
  async function startPublish() {
    if (!draft || publishing || navigationPendingRef.current || !canMoveToReady) return;
    if (!draft.selected_thumbnail_key) {
      alert("대표 이미지를 먼저 생성·선택해주세요.");
      return;
    }
    beginLeaving();
    let navigating = false;
    setPublishing(true);
    try {
      if (!(await saveLatest())) return;
      const res = await fetch(`/api/publish/ready/${id}`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        alert(data.error ?? "발행대기 전환에 실패했습니다.");
        return;
      }
      // 메인으로 이동 — 발행대기 섹션에서 확인.
      if (await saveLatest()) { navigating = true; router.push("/"); }
    } catch (err) {
      setActionMessage(`발행대기 전환 실패: ${String(err)}`);
    } finally {
      setPublishing(false);
      if (!navigating) { navigationPendingRef.current = false; setLeaving(false); }
    }
  }

  async function generateThumbnails() {
    if (thumbLoading) return;
    setThumbLoading(true);
    setThumbError(null);
    const abort = new AbortController();
    thumbAbortRef.current = abort;
    if (!(await saveLatest()) || abort.signal.aborted) {
      setThumbLoading(false);
      thumbAbortRef.current = null;
      return;
    }
    // 즉시 메인 이미지 슬롯을 pending으로 표시 → 사용자에게 진행감 부여
    const startedAt = Date.now();
    setSlots(
      SLOT_DEFAULTS.map((s) => ({
        key: s.key,
        modelTag: s.modelTag,
        status: "pending" as const,
        startedAt,
      }))
    );

    let failed = false;
    try {
      const res = await fetch(`/api/drafts/${id}/thumbnails`, {
        method: "POST",
        headers: { Accept: "text/event-stream" },
        signal: abort.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status}`);
      }

      // SSE 파싱 — lib/sse.ts의 parseSSE 사용
      for await (const { event: ev, data } of parseSSE(res.body)) {
        if (ev === "slot") {
          const p = data as {
            key: SlotKey;
            status: "done" | "failed";
            candidate: ThumbnailCandidate | null;
            error: string | null;
            retained?: SlotState | null;
            baseRevision: number | null;
            revision: number | null;
          };
          if (typeof p.revision === "number") await acceptServerThumbnail(p.key, p.revision, p.baseRevision);
          showThumbnailResult(p);
        } else if (ev === "error") {
          const e = data as { message: string };
          throw new Error(e.message);
        }
        // "done"·"init" 등 다른 이벤트는 무시
      }
    } catch (err) {
      failed = true;
      if (err instanceof Error && err.name === "AbortError") return;
      setThumbError(err instanceof Error ? err.message : String(err));
    } finally {
      setSlots((prev) => prev?.map((slot) => slot.status === "pending"
        ? { ...slot, status: "failed", error: abort.signal.aborted ? "생성이 취소되었습니다." : "생성이 완료되지 않았습니다. 다시 시도해주세요." }
        : slot) ?? null);
      if (failed || abort.signal.aborted) await reloadThumbnailCache(abort.signal.aborted);
      if (thumbAbortRef.current === abort) thumbAbortRef.current = null;
      setThumbLoading(false);
    }
  }

  async function startRepair() {
    if (!draft || repairJob?.status === "pending" || repairJob?.status === "running") return;
    if (!(await saveLatest())) return;
    const signal = lifecycleRef.current?.signal;
    try {
      const data = await fetchJson<{ job: RepairJobView }>(`/api/drafts/${id}/repair`, { method: "POST", signal });
      if (signal?.aborted) return;
      setRepairJob(data.job);
      void pollRepair(data.job.id);
    } catch (err) {
      if (!signal?.aborted) setActionMessage(`수리 시작 실패: ${String(err)}`);
    }
  }

  async function pollRepair(jobId: number) {
    const signal = lifecycleRef.current?.signal;
    if (!signal || signal.aborted) return;
    await poll({
      signal, intervalMs: 1500,
      request: (signal) => fetchJson<RepairJobView>(`/api/drafts/repair/jobs/${jobId}`, { signal }),
      onValue: (job) => {
        setRepairJob(job);
        if (job.status === "succeeded") {
          setEditorialInvalidated(true);
          setActionMessage("수리가 완료되었습니다. 현재 편집은 유지됩니다. 서버 결과는 이 글을 새 탭에서 열어 확인하세요.");
        }
        if (job.status === "failed") setActionMessage(`수리 실패: ${job.error}`);
      },
      shouldContinue: (job) => job.status === "pending" || job.status === "running",
      onError: (err) => setActionMessage(`수리 상태 확인 실패 (재시도 중): ${String(err)}`),
    });
  }

  async function cancelRepair() {
    if (!repairJob) return;
    await fetchJson(`/api/drafts/repair/jobs/${repairJob.id}`, { method: "DELETE", signal: lifecycleRef.current?.signal })
      .catch((err) => { if (!lifecycleRef.current?.signal.aborted) setActionMessage(`수리 취소 실패: ${String(err)}`); });
  }

  async function startEditorialReview() {
    if (!draft || editorial?.job?.status === "pending" || editorial?.job?.status === "running") return;
    if (!(await saveLatest())) return;
    const signal = lifecycleRef.current?.signal;
    try {
      const data = await fetchJson<{ job: EditorialJobView }>(`/api/drafts/${id}/editorial`, { method: "POST", signal });
      if (signal?.aborted) return;
      setEditorialLoadError(null);
      setEditorial((current) => ({ ...current, current: current?.current ?? null, repair: current?.repair ?? null, job: data.job }));
      void pollEditorial(data.job.id);
    } catch (err) {
      if (!signal?.aborted) setActionMessage(`평가 시작 실패: ${String(err)}`);
    }
  }

  async function pollEditorial(jobId: number) {
    const signal = lifecycleRef.current?.signal;
    if (!signal || signal.aborted) return;
    await poll({
      signal, intervalMs: 1500,
      request: (signal) => fetchJson<EditorialJobView>(`/api/drafts/editorial/jobs/${jobId}`, { signal }),
      onValue: (job) => {
        setEditorial((current) => ({ ...current, current: current?.current ?? null, repair: current?.repair ?? null, job }));
        if (job.status === "succeeded") setActionMessage("편집 평가가 완료되었습니다. 현재 편집은 유지됩니다. 서버 결과는 이 글을 새 탭에서 열어 확인하세요.");
        if (job.status === "failed") setActionMessage(`평가 실패: ${job.error}`);
      },
      shouldContinue: (job) => job.status === "pending" || job.status === "running",
      onError: (err) => setActionMessage(`평가 상태 확인 실패 (재시도 중): ${String(err)}`),
    });
  }

  async function cancelEditorialReview() {
    if (!editorial?.job) return;
    await fetchJson(`/api/drafts/editorial/jobs/${editorial.job.id}`, { method: "DELETE", signal: lifecycleRef.current?.signal })
      .catch((err) => { if (!lifecycleRef.current?.signal.aborted) setActionMessage(`평가 취소 실패: ${String(err)}`); });
  }

  function cancelThumbnails() {
    thumbAbortRef.current?.abort();
  }

  // 단일 슬롯 재생성 — 실패한 슬롯만 다시 시도. 다른 슬롯에는 영향 없음.
  async function regenerateSlot(key: SlotKey) {
    if (thumbLoading) return;
    setThumbLoading(true);
    setThumbError(null);
    const abort = new AbortController();
    thumbAbortRef.current = abort;
    if (!(await saveLatest()) || abort.signal.aborted) {
      setThumbLoading(false);
      thumbAbortRef.current = null;
      return;
    }
    setSlots((prev) =>
      SLOT_DEFAULTS.map((defaults) => prev?.find((slot) => slot.key === defaults.key) ?? {
        ...defaults, status: "failed" as const, error: "아직 생성하지 않았습니다.",
      }).map((s) =>
        s.key === key
          ? { ...s, status: "pending" as const, candidate: undefined, error: undefined, startedAt: Date.now() }
          : s
      )
    );
    let failed = false;
    try {
      const res = await fetch(`/api/drafts/${id}/thumbnails/${key}`, {
        method: "POST",
        signal: abort.signal,
      });
      const data = (await res.json()) as {
        key: SlotKey;
        status: "done" | "failed";
        candidate: ThumbnailCandidate | null;
        error: string | null;
        retained?: SlotState | null;
        baseRevision: number | null;
        revision: number | null;
      };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (typeof data.revision === "number") await acceptServerThumbnail(key, data.revision, data.baseRevision);
      showThumbnailResult(data);
    } catch (err) {
      failed = true;
      setSlots((prev) =>
        (prev ?? []).map((s) =>
          s.key === key
            ? {
                ...s,
                status: "failed" as const,
                error: abort.signal.aborted ? "생성이 취소되었습니다." : String(err),
              }
            : s
        )
      );
    } finally {
      if (failed || abort.signal.aborted) await reloadThumbnailCache(abort.signal.aborted);
      if (thumbAbortRef.current === abort) thumbAbortRef.current = null;
      setThumbLoading(false);
    }
  }

  async function reloadThumbnailCache(cancelled: boolean) {
    const signal = lifecycleRef.current?.signal;
    if (!signal || signal.aborted) return;
    try {
      const cached = await fetchJson<{ slots: SlotState[] | null }>(`/api/drafts/${id}/thumbnails`, { signal, cache: "no-store" });
      if (signal.aborted) return;
      setSlots(cached.slots);
      if (cancelled) setThumbError("생성 취소됨. 서버에 저장된 이전 이미지와 완료된 이미지를 다시 불러왔습니다.");
    } catch {
      if (!signal.aborted) setThumbError("저장된 이미지 상태를 다시 확인하지 못했습니다. 새로고침 후 확인해주세요.");
    }
  }

  function selectThumbnail(key: string) {
    if (!draft) return;
    setDraft({ ...draft, selected_thumbnail_key: key });
  }

  function showThumbnailResult(result: {
    key: SlotKey; status: "done" | "failed"; candidate: ThumbnailCandidate | null;
    error: string | null; retained?: SlotState | null;
  }) {
    const retained = result.status === "failed" && result.retained?.key === result.key &&
      result.retained.status === "done" && result.retained.candidate ? result.retained : null;
    setSlots(current => (current ?? []).map(slot => slot.key === result.key
      ? retained ?? { ...slot, status: result.status, candidate: result.candidate ?? undefined, error: result.error ?? undefined }
      : slot));
    if (retained) setThumbError(`이미지 재생성 실패: 이전 이미지를 유지합니다. ${result.error ?? "생성을 완료하지 못했습니다."}`);
  }

  async function acceptServerThumbnail(key: string, revision: number, baseRevision: number | null | undefined) {
    // Reconcile an already-received thumbnail after the current PATCH but
    // before queued PATCHes, which must use its acknowledged revision.
    const pendingSave = saveInFlightRef.current;
    const previous = thumbnailAcknowledgementRef.current;
    const acknowledgement = (async () => {
      if (previous) await previous;
      if (pendingSave && !(await pendingSave)) return;
      if (navigationPendingRef.current || saveStatusRef.current === "conflict" || revision <= revisionRef.current) return;
      if (baseRevision !== revisionRef.current || revision !== baseRevision + 1) {
        saveStatusRef.current = "conflict";
        setSaveStatus("conflict");
        setSaveMessage("이미지 생성 중 다른 본문 저장이 반영되었습니다. 현재 편집을 보존하고 새로고침 후 서버 내용을 확인해주세요.");
        return;
      }
      revisionRef.current = revision;
      const baseline = parseSerializedDraft(lastSavedContentRef.current);
      if (baseline) {
        baseline.selected_thumbnail_key = key;
        lastSavedContentRef.current = JSON.stringify(baseline);
      }
      if (draftRef.current) draftRef.current = { ...draftRef.current, selected_thumbnail_key: key, revision };
      setDraft((current) => current ? { ...current, selected_thumbnail_key: key, revision } : current);
    })();
    thumbnailAcknowledgementRef.current = acknowledgement;
    try {
      await acknowledgement;
    } finally {
      if (thumbnailAcknowledgementRef.current === acknowledgement) thumbnailAcknowledgementRef.current = null;
      setSaveCycle(value => value + 1);
    }
  }

  async function assist(action: string) {
    if (!draft || assistLoading || navigationPendingRef.current) return;
    const textarea = textareaRef.current;
    const start = textarea?.selectionStart ?? 0;
    const end = textarea?.selectionEnd ?? 0;
    const selected = start !== end ? draft.body_md.slice(start, end) : "";
    if (selected.trim().length < 20) {
      alert("수정할 문단을 20자 이상 드래그해서 선택해주세요.");
      return;
    }
    setAssistLoading(action);
    setAssistResult(null);
    const snapshot = draft.body_md;
    const abort = new AbortController();
    assistAbortRef.current = abort;
    const signal = lifecycleRef.current
      ? AbortSignal.any([lifecycleRef.current.signal, abort.signal]) : abort.signal;
    try {
      const res = await fetch(`/api/drafts/${id}/assist`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal,
        body: JSON.stringify({ action, text: selected }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "AI 보조 실패");
      if (signal.aborted || navigationPendingRef.current) return;
      if (typeof data.result !== "string") throw new Error("AI 응답에 결과가 없습니다.");
      if (draftRef.current?.body_md !== snapshot) {
        setAssistResult(data.result);
        return;
      }
      const next = snapshot.slice(0, start) + data.result + snapshot.slice(end);
      setDraft((current) => current?.body_md === snapshot ? { ...current, body_md: next } : current);
      requestAnimationFrame(() => {
        textarea?.focus();
        textarea?.setSelectionRange(start, start + data.result.length);
      });
    } catch (err) {
      if (!signal?.aborted) setActionMessage(`AI 보조 실패: ${String(err)}`);
    } finally {
      if (assistAbortRef.current === abort) assistAbortRef.current = null;
      setAssistLoading(null);
    }
  }

  function insertInternalLink(link: LinkCandidate) {
    if (!draft || !link.url) return;
    if (draft.body_md.includes(link.url)) return;

    const markdown = `[${link.anchorText || link.title}](${link.url})`;
    const textarea = textareaRef.current;
    const start = textarea?.selectionStart ?? draft.body_md.length;
    const end = textarea?.selectionEnd ?? start;
    const before = draft.body_md.slice(0, start);
    const after = draft.body_md.slice(end);
    const prefix = before.endsWith("\n") || before.length === 0 ? "" : " ";
    const suffix = after.startsWith("\n") || after.length === 0 ? "" : " ";
    const next = `${before}${prefix}${markdown}${suffix}${after}`;
    const nextCursor = start + prefix.length + markdown.length;

    setDraft({ ...draft, body_md: next });
    requestAnimationFrame(() => {
      textarea?.focus();
      textarea?.setSelectionRange(nextCursor, nextCursor);
    });
  }

  function downloadThumbnail(candidate: ThumbnailCandidate) {
    if (!draft) return;
    const slug = (draft.title || "thumbnail").replace(/[\\/:*?"<>|]/g, "_").slice(0, 40);
    const filename = `${slug}-${candidate.id}.${candidate.ext}`;
    const a = document.createElement("a");
    a.href = candidate.url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  if (!draft) {
    return (
      <div className="p-8 text-zinc-500">
        {loadError ? `초안을 불러오지 못했습니다: ${loadError}` : "불러오는 중..."}
      </div>
    );
  }

  return (
    <div className="flex h-screen flex-col overflow-y-auto bg-zinc-50 dark:bg-zinc-950">
      <header className="shrink-0 border-b bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-2 px-4 py-3">
          <div className="flex items-center gap-3">
            <button
              onClick={goBack}
              disabled={leaving}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-sm text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
            >
              <ArrowLeft className="h-4 w-4" /> {leaving ? "저장 후 이동 중..." : "뒤로"}
            </button>
            <span className="text-xs text-zinc-400">|</span>
            <span className="text-xs text-zinc-500">{draft.topic_category}</span>
          </div>
          <div className="flex items-center gap-2 whitespace-nowrap">
            <span
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className={`text-[11px] ${saveStatus === "error" || saveStatus === "conflict" ? "text-red-600" : "text-zinc-400"}`}
              title={saveMessage ?? undefined}
            >
              {saveStatusLabel(saveStatus, savedAt)}
            </span>
            <button
              onClick={() => save()}
              disabled={saving || leaving || publishing}
              className="inline-flex items-center gap-1 rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
            >
              <Save className="h-3.5 w-3.5" /> {saving ? "저장 중..." : "저장"}
            </button>
            <button
              onClick={startPublish}
              disabled={leaving || publishing || !canMoveToReady}
              className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
              title={publishExplanation}
            >
              <Send className="h-3.5 w-3.5" /> {publishing ? "처리 중..." : "발행대기로"}
            </button>
          </div>
        </div>
        {saveMessage && <p role="alert" className="px-4 pb-2 text-xs text-red-600">저장하지 못했습니다: {saveMessage} 현재 편집은 유지됩니다. 저장 버튼으로 다시 시도하세요.</p>}
        {actionMessage && <p role="alert" className="px-4 pb-2 text-xs text-amber-700">{actionMessage}
          {(repairJob?.status === "succeeded" || editorial?.job?.status === "succeeded") && (
            <a href={`/edit/${id}`} target="_blank" rel="noreferrer" className="ml-2 underline">서버 결과 새 탭에서 보기</a>
          )}
        </p>}
        {(draft.topic_status === "scheduled" || draft.topic_status === "published") && (
          <p className="px-4 pb-2 text-xs font-medium text-amber-700">로컬 초안만 수정합니다. 티스토리의 예약·발행 글에는 반영되지 않습니다.</p>
        )}
      </header>

      <div inert={leaving || publishing} className="max-h-[390px] shrink-0 overflow-y-auto border-b bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <div className="mx-auto max-w-[1600px] space-y-2 px-4 py-2">
          {refreshTaskId && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-cyan-200 bg-cyan-50 px-3 py-2 text-xs text-cyan-900 dark:border-cyan-900 dark:bg-cyan-950 dark:text-cyan-100">
              <div>
                GSC 업데이트 큐 #{refreshTaskId}에서 열린 글입니다.
                {refreshTaskMessage && <span className="ml-2 font-medium">{refreshTaskMessage}</span>}
              </div>
              <div className="flex items-center gap-1">
                {(["in_progress", "done", "snoozed"] as const).map((status) => (
                  <button
                    key={status}
                    onClick={() => updateRefreshTaskStatus(status)}
                    disabled={Boolean(refreshTaskUpdating)}
                    className="rounded-md border border-cyan-300 bg-white px-2 py-1 text-[11px] font-medium text-cyan-800 hover:bg-cyan-100 disabled:opacity-50 dark:border-cyan-800 dark:bg-cyan-900 dark:text-cyan-100 dark:hover:bg-cyan-800"
                  >
                    {refreshTaskUpdating === status ? "변경 중" : refreshTaskStatusLabel(status)}
                  </button>
                ))}
              </div>
            </div>
          )}
          <input
            aria-label="글 제목"
            value={draft.title}
            onChange={(e) => setDraft({ ...draft, title: e.target.value })}
            placeholder="제목"
            className="w-full bg-transparent text-xl font-bold tracking-tight outline-none"
          />
          <input
            aria-label="메타 설명"
            value={draft.meta_description}
            onChange={(e) => setDraft({ ...draft, meta_description: e.target.value })}
            placeholder="메타 설명 (90~150자 권장, 최대 160자)"
            className="w-full bg-transparent text-sm text-zinc-600 outline-none dark:text-zinc-400"
          />
          <div className="flex items-center gap-2">
            <input
              aria-label="태그"
              value={draft.tags}
              onChange={(e) => setDraft({ ...draft, tags: e.target.value })}
              placeholder="태그 (콤마 구분)"
              className="flex-1 rounded-md bg-zinc-100 px-2 py-1 text-xs outline-none dark:bg-zinc-800"
            />
            <input
              aria-label="티스토리 카테고리"
              value={draft.tistory_category}
              onChange={(e) => setDraft({ ...draft, tistory_category: e.target.value })}
              placeholder="카테고리"
              className="w-64 rounded-md bg-zinc-100 px-2 py-1 text-xs outline-none dark:bg-zinc-800"
            />
          </div>
          <ThumbnailSection
            slots={slots}
            bodyMarkdown={draft.body_md}
            loading={thumbLoading}
            error={thumbError}
            onGenerate={generateThumbnails}
            onCancel={cancelThumbnails}
            onDownload={downloadThumbnail}
            onZoom={(c) => setZoomTarget(c)}
            selectedKey={draft.selected_thumbnail_key}
            onSelect={selectThumbnail}
            onRegenerateSlot={regenerateSlot}
          />
          <div className="grid grid-cols-2 items-start gap-2">
            <details className="rounded-md border border-zinc-200 dark:border-zinc-700">
              <summary className="cursor-pointer px-3 py-1.5 text-xs">
                발행 전 확인 · 필수 {qualityBlocks}개 · 권고 {qualityWarnings}개
                {draft.quality_state === "RESEARCH_REQUIRED" && <span className="mt-1 block break-words text-amber-800 dark:text-amber-300">추가 조사 필요 (RESEARCH_REQUIRED) · {parseReasons(draft.quality_reasons).join(" / ") || "공식 근거 수집 필요"} · 근거 보완 후 수동 검토</span>}
                {repairJob?.status === "failed" && <span className="mt-1 block break-words text-red-700 dark:text-red-300">자동 수리 실패 · {repairJob.error || "수리를 완료하지 못했습니다."} · 사유 확인 후 직접 수정 또는 재시도</span>}
              </summary>
              <p className="px-3 py-1 text-xs text-amber-700">{publishExplanation}</p>
              <QualityPanel
                checks={qualityChecks}
                blocks={qualityBlocks}
                warnings={qualityWarnings}
                hasThumbnail={Boolean(draft.selected_thumbnail_key)}
                qualityState={draft.quality_state}
                qualityReasons={draft.quality_reasons}
                repairJob={repairJob}
                onRepair={startRepair}
                onCancelRepair={cancelRepair}
              />
            </details>
            <details className="rounded-md border border-zinc-200 dark:border-zinc-700">
              <summary className="cursor-pointer px-3 py-1.5 text-xs" aria-live="polite">
                <span className={`font-semibold ${editorialStatus.passed ? "text-emerald-700 dark:text-emerald-300" : "text-amber-800 dark:text-amber-300"}`}>독립 편집 평가 · {editorialStatus.label}</span>
                <span className="ml-2 text-zinc-500">{editorialStatus.action}</span>
                {editorialStatus.reason && <span className="mt-1 block break-words text-zinc-600 dark:text-zinc-300">{editorialStatus.reason}</span>}
              </summary>
              <EditorialPanel
                detail={editorial}
                currentContent={editorialCurrent}
                status={editorialStatus}
                onReview={startEditorialReview}
                onCancel={cancelEditorialReview}
              />
            </details>
          </div>
          {zoomTarget && (
            <ThumbnailLightbox
              candidate={zoomTarget}
              onClose={() => setZoomTarget(null)}
              onDownload={() => {
                downloadThumbnail(zoomTarget);
              }}
            />
          )}
        </div>
      </div>

      <main inert={leaving || publishing} className="mx-auto grid min-h-[450px] w-full max-w-[1600px] flex-none grid-cols-1 gap-0 lg:flex-1 lg:grid-cols-[1fr_1fr_260px] lg:overflow-hidden">
        <section aria-label="본문 미리보기" className="h-[550px] overflow-y-auto border-r bg-white p-7 lg:h-auto lg:min-h-0 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="mb-4 border-b pb-3 text-xs text-zinc-500 dark:border-zinc-800">
            <h2 className="font-semibold text-zinc-700 dark:text-zinc-300">발행 구성 미리보기</h2>
            <p className="mt-1">본문·이미지·광고의 배치 규칙을 공유합니다. 스킨과 실제 광고 노출·크기는 다를 수 있습니다.</p>
            <p className="mt-1">선택된 대표 이미지와 준비된 삽화만 표시합니다. 삽화는 선택 사항이며 본문 섹션 3개부터 배치합니다. 파일 검증·업로드 실패 시 제외될 수 있습니다.</p>
            <p className="mt-1" aria-live="polite">
              {adPreviewState === "loading" ? "광고 설정 확인 중..."
                : adPreviewState === "enabled" ? "광고 켜짐 · 섹션 3개부터 자리표시자만 표시합니다."
                : adPreviewState === "disabled" ? "광고 꺼짐 · 자리표시자를 표시하지 않습니다."
                : adPreviewState === "error" ? "광고 설정 조회 실패 · 배치를 확인할 수 없습니다. 새로고침해 다시 확인하세요."
                : "광고 설정 알 수 없음 · 자리표시자를 표시하지 않습니다."}
            </p>
          </div>
          <article className="prose prose-sm prose-zinc max-w-none dark:prose-invert prose-headings:tracking-tight prose-p:leading-7 prose-li:leading-7">
            <h1>{draft.title}</h1>
            {/* Escaped article HTML and local images only; ads are inert placeholders. */}
            <div dangerouslySetInnerHTML={{ __html: previewHtml }} />
          </article>
        </section>

        <section className="flex min-h-[400px] flex-col overflow-hidden bg-zinc-50 lg:min-h-0 dark:bg-zinc-950">
          <div className="flex flex-wrap items-center gap-1 border-b bg-white px-3 py-2 text-sm dark:border-zinc-800 dark:bg-zinc-900">
            <span className="mr-1 text-zinc-500">선택 문단 AI 보조</span>
            <AssistButton label="쉽게" action="easy" loading={assistLoading} onClick={assist} />
            <AssistButton label="예시" action="example" loading={assistLoading} onClick={assist} />
            <AssistButton label="표" action="table" loading={assistLoading} onClick={assist} />
            <AssistButton label="자연스럽게" action="humanize" loading={assistLoading} onClick={assist} />
          </div>
          {assistResult !== null && (
            <div className="shrink-0 border-b border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              <p>요청 중 본문이 변경되어 AI 결과를 적용하지 않았습니다. 필요한 부분만 복사해 사용하세요.</p>
              <textarea aria-label="미적용 AI 결과" readOnly value={assistResult} className="mt-2 h-20 w-full resize-y rounded border bg-white p-2" />
              <button onClick={() => setAssistResult(null)} className="mt-1 underline">결과 닫기</button>
            </div>
          )}
          <textarea
            aria-label="본문 Markdown"
            ref={textareaRef}
            value={draft.body_md}
            onChange={(e) => setDraft({ ...draft, body_md: e.target.value })}
            className="min-h-0 w-full flex-1 resize-none bg-transparent p-6 text-[15px] leading-8 outline-none"
            spellCheck={false}
          />
        </section>

        <aside className="overflow-y-auto border-l bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
          <InternalLinks links={links} body={draft.body_md} onInsert={insertInternalLink} />
          <VersionList versions={versions} />
        </aside>
      </main>
    </div>
  );
}

type SerializedDraft = Pick<
  DraftFull,
  | "title"
  | "body_md"
  | "tags"
  | "meta_description"
  | "tistory_category"
  | "selected_thumbnail_key"
>;

function serializeDraft(draft: DraftFull): string {
  return JSON.stringify({
    title: draft.title,
    body_md: draft.body_md,
    tags: draft.tags,
    meta_description: draft.meta_description,
    tistory_category: draft.tistory_category,
    selected_thumbnail_key: draft.selected_thumbnail_key,
  } satisfies SerializedDraft);
}

function editorialContent(draft: DraftFull | null): string | null {
  return draft ? JSON.stringify([draft.title, draft.meta_description, draft.body_md]) : null;
}

function parseSerializedDraft(value: string): SerializedDraft | null {
  try {
    return JSON.parse(value) as SerializedDraft;
  } catch {
    return null;
  }
}

function parseDbDate(value: string | null): Date | null {
  if (!value) return null;
  const parsed = new Date(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function saveStatusLabel(status: SaveStatus, savedAt: Date | null): string {
  if (status === "dirty") return "저장되지 않은 변경";
  if (status === "saving") return "자동 저장 중...";
  if (status === "error") return "저장 실패 · 다시 시도";
  if (status === "conflict") return "저장 충돌 · 새로고침 필요";
  if (savedAt) return `저장됨 ${savedAt.toLocaleTimeString()}`;
  return "변경 없음";
}

function VersionList({ versions }: { versions: DraftVersionRow[] }) {
  return (
    <section className="mt-4 rounded-lg border p-3 dark:border-zinc-700">
      <h2 className="text-sm font-semibold">최근 저장 이력</h2>
      {versions.length === 0 ? (
        <p className="mt-2 text-xs text-zinc-400">아직 저장 이력이 없습니다.</p>
      ) : (
        <div className="mt-2 space-y-1.5">
          {versions.map((version) => (
            <div key={version.id} className="flex items-center justify-between gap-2 text-xs">
              <span className="truncate text-zinc-600 dark:text-zinc-400">
                {version.source === "auto" ? "자동" : "수동"} · {version.title ?? "제목 없음"}
              </span>
              <span className="shrink-0 text-[10px] text-zinc-400">
                {new Date(version.saved_at).toLocaleTimeString()}
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function QualityPanel({
  checks,
  blocks,
  warnings,
  hasThumbnail,
  qualityState,
  qualityReasons,
  repairJob,
  onRepair,
  onCancelRepair,
}: {
  checks: PublishPlanCheck[];
  blocks: number;
  warnings: number;
  hasThumbnail: boolean;
  qualityState: DraftFull["quality_state"];
  qualityReasons: string | null;
  repairJob: RepairJobView | null;
  onRepair: () => void;
  onCancelRepair: () => void;
}) {
  const visible = checks.filter((check) => check.level !== "ok").slice(0, 8);
  const ready = blocks === 0 && hasThumbnail;
  return (
    <section className={`rounded-xl border p-4 ${ready ? "border-emerald-200 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950/40" : "border-amber-200 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/40"}`}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className={`text-base font-black ${ready ? "text-emerald-900 dark:text-emerald-100" : "text-amber-900 dark:text-amber-100"}`}>
            {ready ? "필수 조건 충족 · 권고 확인" : "발행 전 확인 필요"}
          </h2>
          <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-300">
            필수 미충족 {blocks}개 · 권고 {warnings}개 · 대표 이미지 {hasThumbnail ? "선택됨" : "필요"}
          </p>
          <p className="mt-1 text-xs font-semibold text-zinc-700 dark:text-zinc-200">
            품질 상태: {qualityState ?? "LEGACY"}
            {qualityState === "RESEARCH_REQUIRED" && ` · ${parseReasons(qualityReasons).join(" / ") || "공식 근거 수집 필요"}`}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <QualityBadge label="필수" value={blocks} tone={blocks > 0 ? "red" : "emerald"} />
          <QualityBadge label="권고" value={warnings} tone={warnings > 0 ? "amber" : "emerald"} />
          <QualityBadge label="체크" value={checks.length} tone="zinc" />
          {qualityState && !["PASSED", "PASSED_WITH_WARNINGS"].includes(qualityState) && (
            <button
              onClick={onRepair}
              disabled={repairJob?.status === "pending" || repairJob?.status === "running"}
              className="rounded-lg bg-violet-600 px-3 py-1.5 text-sm font-bold text-white disabled:opacity-50"
            >
              {repairJob?.status === "pending" || repairJob?.status === "running"
                ? repairJob.progress?.message ?? "자동 수리 중"
                : "자동 수리 재시도"}
            </button>
          )}
          {(repairJob?.status === "pending" || repairJob?.status === "running") && (
            <button onClick={onCancelRepair} className="rounded-lg border px-3 py-1.5 text-sm">취소</button>
          )}
        </div>
      </div>
      {visible.length > 0 ? (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {visible.map((check) => (
            <span key={`${check.area}-${check.label}`} className={publishHardBlocks([check]).length
              ? "rounded-full bg-red-100 px-2.5 py-1 text-xs font-medium text-red-800 dark:bg-red-950 dark:text-red-100"
              : "rounded-full bg-amber-100 px-2.5 py-1 text-xs font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-100"}
            >
              {publishHardBlocks([check]).length ? "필수" : "권고"} · {check.label}: {check.detail}
            </span>
          ))}
        </div>
      ) : (
        <p className="mt-3 text-sm font-medium text-emerald-700 dark:text-emerald-200">
          제목, 리드, 구조, 본문 길이, 태그, 내부 링크 품질 체크를 통과했습니다.
        </p>
      )}
    </section>
  );
}

const EDITORIAL_SCORE_LABELS: Record<keyof EditorialReviewView["scores"], string> = {
  taskCompletion: "과업 완결",
  factualDiscipline: "사실 규율",
  titleAlignment: "제목 정합",
  nonDeveloperFit: "비개발자 적합",
  naturalness: "자연스러움",
  structure: "구조",
};

function describeEditorialStatus(detail: EditorialDetail | null, currentContent: boolean, loadError: string | null) {
  const status = (label: string, reason: string, action: string, passed = false) => ({ label, reason, action, passed });
  if (loadError) return status("조회 실패", loadError, "새 탭에서 다시 열어 상태 확인");
  if (!detail) return status("상태 확인 중", "", "저장된 평가를 불러오는 중");
  const job = detail.job;
  if (job?.status === "pending" || job?.status === "running") {
    return status("검토 중", job.progress?.message ?? "편집 평가 진행 중", "완료 후 결과 확인");
  }
  if (job?.status === "failed") return status("평가 실패", job.error ?? "평가를 완료하지 못했습니다.", "실패 사유 확인 후 평가 재시도");
  if (job?.status === "cancelled") return status("검토 취소됨", "평가가 완료되지 않았습니다.", "필요하면 독립 평가 실행");
  const review = currentContent ? detail.current : detail.reviews?.[0] ?? detail.current;
  const completed = job?.status === "succeeded";
  const verdict = completed ? job.result?.verdict : review?.verdict;
  const repairOutcome = completed ? job.result?.repairOutcome : detail.repair?.outcome;
  const repairLabel = repairOutcome === "malformed" ? "수정 실패 (응답 형식 오류)"
    : repairOutcome === "guard_rejected" ? "수정 거부 (보존 검사)"
    : repairOutcome === "unchanged" ? "수정 미반영"
    : repairOutcome === "failed" ? "수정 실패" : "";
  const reasons = completed ? [] : [
    ...(review?.validationError ? [review.validationError] : []),
    ...(detail.repair?.reasons ?? []),
    ...(review?.findings.filter((finding) => finding.severity === "block").map((finding) => finding.detail) ?? []),
  ];
  if (!reasons.length && !completed && review?.findings[0]) reasons.push(review.findings[0].detail);
  const stale = Boolean(review) && !currentContent && !completed;
  const label = [
    stale ? "검토 후 변경됨" : "",
    verdict === "RESEARCH_REQUIRED" ? "추가 조사 필요 (RESEARCH_REQUIRED)"
      : review?.validationError && !completed ? "평가 응답 오류"
      : verdict === "REJECTED" ? "검토 반려 (REJECTED)"
      : verdict === "REPAIRABLE" ? "수정 필요"
      : verdict === "PASS" ? stale ? "이전 PASS" : completed ? "서버 평가 PASS · 현재 편집 미확인" : "현재 본문 통과 (PASS)"
      : completed ? "평가 완료 · 결과 확인 필요" : review ? "평가 확인 필요" : "미검토",
    repairLabel,
  ].filter(Boolean).join(" · ");
  const action = completed ? "서버 결과 새 탭에서 확인"
    : stale ? "현재 본문을 다시 검토"
    : verdict === "RESEARCH_REQUIRED" ? "공식 근거 보완 후 수동 검토"
    : repairLabel ? "수정 사유 확인 후 직접 수정"
    : verdict === "REJECTED" ? "반려 사유 확인 후 내용 재작성"
    : review?.validationError ? "응답 오류 확인 후 평가 재시도"
    : verdict === "REPAIRABLE" ? "지적한 문장을 수정 후 재검토"
    : verdict === "PASS" ? "최종 본문 확인"
    : "필요하면 독립 평가 실행";
  return status(label, [...new Set(reasons)].join(" / "), action,
    verdict === "PASS" && currentContent && !completed && !repairLabel && !review?.validationError);
}

function EditorialPanel({
  detail,
  currentContent,
  status,
  onReview,
  onCancel,
}: {
  detail: EditorialDetail | null;
  currentContent: boolean;
  status: ReturnType<typeof describeEditorialStatus>;
  onReview: () => void;
  onCancel: () => void;
}) {
  const review = currentContent && detail?.job?.status !== "succeeded" ? detail?.current : null;
  const running = detail?.job?.status === "pending" || detail?.job?.status === "running";
  const passed = status.passed;
  return (
    <section className={`rounded-xl border p-4 ${passed ? "border-emerald-200 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950/40" : "border-violet-200 bg-violet-50 dark:border-violet-900 dark:bg-violet-950/30"}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-black">독립 편집 평가 · 발행 필수 아님</h2>
          <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-300">
            {review
              ? `${review.verdict} · 신뢰도 ${(review.confidence * 100).toFixed(0)}% · ${review.modelIdentity?.status === "different_model" ? "별도 모델 확인" : review.modelIdentity?.status === "same_model" ? "같은 모델 · 새 컨텍스트" : "모델 분리 미확인 · 새 컨텍스트"}`
              : status.label}
          </p>
        </div>
        <div className="flex gap-2">
          <button onClick={onReview} disabled={running} className="rounded-lg bg-violet-600 px-3 py-1.5 text-sm font-bold text-white disabled:opacity-50">
            {running ? detail?.job?.progress?.message ?? "평가 중" : review ? "평가 재시도" : "독립 평가 실행"}
          </button>
          {running && <button onClick={onCancel} className="rounded-lg border px-3 py-1.5 text-sm">취소</button>}
        </div>
      </div>
      {review && (
        <>
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
            {(Object.keys(EDITORIAL_SCORE_LABELS) as (keyof EditorialReviewView["scores"])[]).map((key) => (
              <div key={key} className="rounded-lg bg-white/80 px-2 py-2 text-center dark:bg-zinc-900/60">
                <div className="text-[10px] text-zinc-500">{EDITORIAL_SCORE_LABELS[key]}</div>
                <div className="text-lg font-black tabular-nums">{review.scores[key]}/5</div>
              </div>
            ))}
          </div>
          {review.findings.length > 0 && (
            <div className="mt-3 space-y-1">
              {review.findings.map((finding, index) => (
                <p key={`${finding.code}-${index}`} className={`text-xs ${finding.severity === "block" ? "text-red-700 dark:text-red-300" : "text-amber-700 dark:text-amber-300"}`}>
                  <strong>{finding.code}</strong>: {finding.detail}{finding.location ? ` (${finding.location})` : ""}
                </p>
              ))}
            </div>
          )}
          {detail?.repair && (
            <p className="mt-3 text-xs text-zinc-600 dark:text-zinc-300">
              수리 결과: <strong>{detail.repair.outcome}</strong>
              {detail.repair.reasons.length ? ` · ${detail.repair.reasons.join(" / ")}` : ""}
            </p>
          )}
          {review.validationError && <p className="mt-2 text-xs text-red-700">검증 실패: {review.validationError}</p>}
        </>
      )}
      {detail?.job?.status === "failed" && <p className="mt-2 text-xs text-red-700">평가 실패: {detail.job.error}</p>}
    </section>
  );
}

function parseReasons(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [value];
  }
}

function QualityBadge({ label, value, tone }: { label: string; value: number; tone: "red" | "amber" | "emerald" | "zinc" }) {
  const tones = {
    red: "bg-red-600 text-white",
    amber: "bg-amber-500 text-white",
    emerald: "bg-emerald-600 text-white",
    zinc: "bg-zinc-700 text-white dark:bg-zinc-200 dark:text-zinc-900",
  } as const;
  return (
    <span className={`rounded-lg px-3 py-1.5 text-sm font-black tabular-nums ${tones[tone]}`}>
      {label} {value}
    </span>
  );
}

function AssistButton({
  label,
  action,
  loading,
  onClick,
}: {
  label: string;
  action: string;
  loading: string | null;
  onClick: (action: string) => void;
}) {
  return (
    <button
      onClick={() => onClick(action)}
      disabled={Boolean(loading)}
      className="inline-flex items-center gap-1 rounded-md border border-zinc-300 px-2 py-1 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
    >
      <Sparkles className="h-3 w-3" /> {loading === action ? "처리 중" : label}
    </button>
  );
}

function refreshTaskStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    in_progress: "진행 중",
    done: "완료",
    snoozed: "보류",
  };
  return labels[status] ?? status;
}

function InternalLinks({
  links,
  body,
  onInsert,
}: {
  links: LinkCandidate[];
  body: string;
  onInsert: (link: LinkCandidate) => void;
}) {
  return (
    <section className="mt-4 rounded-lg border p-3 dark:border-zinc-700">
      <h2 className="flex items-center gap-1 text-sm font-semibold">
        <LinkIcon className="h-3.5 w-3.5" /> 내부 링크 후보
      </h2>
      {links.length === 0 ? (
        <p className="mt-2 text-xs text-zinc-400">추천할 발행 글이 아직 없습니다.</p>
      ) : (
        <div className="mt-2 space-y-2">
          {links.map((link) => {
            const inserted = Boolean(link.url && body.includes(link.url));
            return (
              <div key={link.title} className="rounded-md bg-zinc-50 p-2 text-xs dark:bg-zinc-800">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-medium">{link.title}</div>
                    <div className="mt-0.5 text-[11px] text-zinc-500">{link.reason}</div>
                  </div>
                  <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${inserted ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-200" : "bg-zinc-200 text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300"}`}>
                    {inserted ? "삽입됨" : "후보"}
                  </span>
                </div>
                {link.anchorText && (
                  <div className="mt-1 rounded bg-white px-1.5 py-1 font-mono text-[11px] text-zinc-600 dark:bg-zinc-900 dark:text-zinc-300">
                    [{link.anchorText}]({link.url})
                  </div>
                )}
                <div className="mt-1 flex items-center gap-2">
                  {link.url && (
                    <a href={link.url} target="_blank" rel="noreferrer" className="text-[11px] text-blue-600 hover:underline">
                      열기
                    </a>
                  )}
                  {link.url && (
                    <button
                      onClick={() => onInsert(link)}
                      disabled={inserted}
                      className="rounded-md border border-zinc-300 px-1.5 py-0.5 text-[11px] hover:bg-white disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-900"
                    >
                      본문에 삽입
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
