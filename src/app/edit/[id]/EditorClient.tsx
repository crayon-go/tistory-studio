"use client";

import {
  useDeferredValue,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import Link from "next/link";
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
import { contentQualityChecks, type ContentQualityCheck } from "@/lib/content-quality";
import { buildPublishHtml } from "@/lib/publish-plan";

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
  current: EditorialReviewView | null;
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
  const [draft, setDraft] = useState<DraftFull | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("clean");
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveCycle, setSaveCycle] = useState(0);
  const [publishing, setPublishing] = useState(false);
  const [slots, setSlots] = useState<SlotState[] | null>(null);
  const [thumbLoading, setThumbLoading] = useState(false);
  const [thumbError, setThumbError] = useState<string | null>(null);
  const [zoomTarget, setZoomTarget] = useState<ThumbnailCandidate | null>(null);
  const [links, setLinks] = useState<LinkCandidate[]>([]);
  const [versions, setVersions] = useState<DraftVersionRow[]>([]);
  const [assistLoading, setAssistLoading] = useState<string | null>(null);
  const [repairJob, setRepairJob] = useState<RepairJobView | null>(null);
  const [editorial, setEditorial] = useState<EditorialDetail | null>(null);
  const [editorialSnapshot, setEditorialSnapshot] = useState<string | null>(null);
  const [refreshTaskId, setRefreshTaskId] = useState<number | null>(null);
  const [refreshTaskMessage, setRefreshTaskMessage] = useState<string | null>(null);
  const [refreshTaskUpdating, setRefreshTaskUpdating] = useState<string | null>(null);
  const thumbAbortRef = useRef<AbortController | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const loadedRef = useRef(false);
  const revisionRef = useRef(0);
  const lastSavedContentRef = useRef("");
  const draftRef = useRef<DraftFull | null>(null);
  const saveInFlightRef = useRef<Promise<boolean> | null>(null);
  const saveAbortRef = useRef<AbortController | null>(null);
  const saveStatusRef = useRef<SaveStatus>("clean");
  draftRef.current = draft;
  saveStatusRef.current = saveStatus;
  const previewBody = useDeferredValue(draft?.body_md ?? "");
  // 발행과 동일한 빌더(buildPublishHtml)로 미리보기 — "보고 승인한 것 = 발행되는 것" 보장.
  // 선두 요약 제거 + meta_description 첫 문단 삽입까지 발행 결과 그대로.
  const previewHtml = useMemo(
    () => buildPublishHtml(previewBody, draft?.meta_description ?? null),
    [previewBody, draft?.meta_description]
  );
  const qualityChecks = useMemo(
    () => draft ? contentQualityChecks(draft) : [],
    [draft]
  );
  const qualityBlocks = qualityChecks.filter((check) => check.level === "block").length;
  const qualityWarnings = qualityChecks.filter((check) => check.level === "warn").length;
  const policyPassed = !draft?.content_policy_version || draft.quality_state === "PASSED" || draft.quality_state === "PASSED_WITH_WARNINGS";
  const editorialPassed = !draft?.editorial_policy_version || (
    editorial?.current?.verdict === "PASS" && editorialSnapshot === editorialContent(draft)
  );
  const canMoveToReady = Boolean(draft?.selected_thumbnail_key) && qualityBlocks === 0 && policyPassed && editorialPassed;

  useEffect(() => {
    if (draft && editorial?.current && editorialSnapshot === null) setEditorialSnapshot(editorialContent(draft));
  }, [draft, editorial, editorialSnapshot]);

  useEffect(() => {
    const taskId = Number(new URLSearchParams(window.location.search).get("refreshTask"));
    if (Number.isInteger(taskId) && taskId > 0) setRefreshTaskId(taskId);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const loadAbort = new AbortController();
    loadedRef.current = false;
    setDraft(null);
    setLoadError(null);
    setSaveStatus("clean");
    fetch(`/api/drafts/${id}`, { signal: loadAbort.signal })
      .then(async (r) => {
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.message ?? data.error ?? `HTTP ${r.status}`);
        return data as DraftFull;
      })
      .then((d: DraftFull) => {
        if (!cancelled) {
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
    // 캐시된 썸네일이 있으면 자동 로드 (페이지 새로고침·재방문 시 유지)
    fetch(`/api/drafts/${id}/thumbnails`, { method: "GET" })
      .then((r) => r.json())
      .then((data: { slots: SlotState[] | null }) => {
        if (!cancelled && data.slots && data.slots.length > 0) {
          setSlots(data.slots);
        }
      })
      .catch(() => {});

    fetch(`/api/drafts/${id}/links`)
      .then((r) => r.json())
      .then((data: { candidates?: LinkCandidate[] }) => {
        if (!cancelled) setLinks(data.candidates ?? []);
      })
      .catch(() => {});

    fetch(`/api/drafts/${id}/versions`)
      .then((r) => r.json())
      .then((data: { versions?: DraftVersionRow[] }) => {
        if (!cancelled) setVersions(data.versions ?? []);
      })
      .catch(() => {});

    fetch(`/api/drafts/${id}/editorial`)
      .then((r) => r.json())
      .then((data: EditorialDetail) => {
        if (cancelled) return;
        setEditorial(data);
        if (data.current) setEditorialSnapshot(editorialContent(draftRef.current));
        if (data.job && ["pending", "running"].includes(data.job.status)) void pollEditorial(data.job.id);
      })
      .catch(() => {});

    fetch(`/api/drafts/${id}/repair`)
      .then((r) => r.json())
      .then((data: { job?: RepairJobView | null }) => {
        if (cancelled || !data.job) return;
        setRepairJob(data.job);
        if (data.job.status === "pending" || data.job.status === "running") void pollRepair(data.job.id);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      loadAbort.abort();
      saveAbortRef.current?.abort();
      thumbAbortRef.current?.abort();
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

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!draftRef.current) return;
      if (
        serializeDraft(draftRef.current) !== lastSavedContentRef.current ||
        saveStatus === "error" ||
        saveStatus === "conflict"
      ) {
        event.preventDefault();
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [saveStatus]);

  async function persistDraft(payload: DraftFull, autoSave: boolean, snapshot: boolean) {
    if (saveInFlightRef.current) {
      if (autoSave) return false;
      await saveInFlightRef.current;
      payload = draftRef.current ?? payload;
    }

    const serialized = serializeDraft(payload);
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
        if (data.snapshot) await loadVersions();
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

  // "발행" → 발행대기(ready) 상태로 전환. 실제 티스토리 업로드는
  // 메인 페이지의 "예약 발행 실행"이 일괄 처리한다.
  async function startPublish() {
    if (!draft || publishing) return;
    if (!draft.selected_thumbnail_key) {
      alert("대표 이미지를 먼저 생성·선택해주세요.");
      return;
    }
    setPublishing(true);
    try {
      if (!(await save(true))) return;
      const res = await fetch(`/api/publish/ready/${id}`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        alert(data.error ?? "발행대기 전환에 실패했습니다.");
        return;
      }
      // 메인으로 이동 — 발행대기 섹션에서 확인.
      window.location.href = "/";
    } finally {
      setPublishing(false);
    }
  }

  async function generateThumbnails() {
    if (thumbLoading) return;
    setThumbLoading(true);
    setThumbError(null);
    const abort = new AbortController();
    thumbAbortRef.current = abort;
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
            revision: number | null;
          };
          if (p.revision !== null) acceptServerThumbnail(p.key, p.revision);
          setSlots((prev) =>
            (prev ?? []).map((s) =>
              s.key === p.key
                ? {
                    ...s,
                    status: p.status,
                    candidate: p.candidate ?? undefined,
                    error: p.error ?? undefined,
                  }
                : s
            )
          );
        } else if (ev === "error") {
          const e = data as { message: string };
          throw new Error(e.message);
        }
        // "done"·"init" 등 다른 이벤트는 무시
      }
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return;
      setThumbError(err instanceof Error ? err.message : String(err));
    } finally {
      if (thumbAbortRef.current === abort) thumbAbortRef.current = null;
      setThumbLoading(false);
    }
  }

  async function startRepair() {
    if (!draft || repairJob?.status === "pending" || repairJob?.status === "running") return;
    if (!(await save(true))) return;
    const res = await fetch(`/api/drafts/${id}/repair`, { method: "POST" });
    const data = (await res.json().catch(() => ({}))) as { job?: RepairJobView; error?: string };
    if (!res.ok || !data.job) {
      alert(data.error ?? "자동 수리 작업을 시작하지 못했습니다.");
      return;
    }
    setRepairJob(data.job);
    void pollRepair(data.job.id);
  }

  async function pollRepair(jobId: number) {
    for (;;) {
      const res = await fetch(`/api/drafts/repair/jobs/${jobId}`);
      const job = (await res.json()) as RepairJobView;
      setRepairJob(job);
      if (["succeeded", "failed", "cancelled"].includes(job.status)) {
        if (job.status === "succeeded") window.location.reload();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  async function cancelRepair() {
    if (!repairJob) return;
    await fetch(`/api/drafts/repair/jobs/${repairJob.id}`, { method: "DELETE" });
  }

  async function startEditorialReview() {
    if (!draft || editorial?.job?.status === "pending" || editorial?.job?.status === "running") return;
    if (!(await save(true))) return;
    const res = await fetch(`/api/drafts/${id}/editorial`, { method: "POST" });
    const data = (await res.json().catch(() => ({}))) as { job?: EditorialJobView; error?: string };
    if (!res.ok || !data.job) {
      alert(data.error ?? "독립 편집 평가를 시작하지 못했습니다.");
      return;
    }
    setEditorial((current) => ({ current: current?.current ?? null, repair: current?.repair ?? null, job: data.job! }));
    void pollEditorial(data.job.id);
  }

  async function pollEditorial(jobId: number) {
    for (;;) {
      const res = await fetch(`/api/drafts/editorial/jobs/${jobId}`);
      const job = (await res.json()) as EditorialJobView;
      setEditorial((current) => ({ current: current?.current ?? null, repair: current?.repair ?? null, job }));
      if (["succeeded", "failed", "cancelled"].includes(job.status)) {
        if (job.status === "succeeded") window.location.reload();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  async function cancelEditorialReview() {
    if (!editorial?.job) return;
    await fetch(`/api/drafts/editorial/jobs/${editorial.job.id}`, { method: "DELETE" });
  }

  function cancelThumbnails() {
    thumbAbortRef.current?.abort();
  }

  // 단일 슬롯 재생성 — 실패한 슬롯만 다시 시도. 다른 슬롯에는 영향 없음.
  async function regenerateSlot(key: SlotKey) {
    setSlots((prev) =>
      (prev ?? []).map((s) =>
        s.key === key
          ? { ...s, status: "pending" as const, error: undefined, startedAt: Date.now() }
          : s
      )
    );
    try {
      const res = await fetch(`/api/drafts/${id}/thumbnails/${key}`, {
        method: "POST",
      });
      const data = (await res.json()) as {
        key: SlotKey;
        status: "done" | "failed";
        candidate: ThumbnailCandidate | null;
        error: string | null;
        revision: number | null;
      };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (data.revision !== null) acceptServerThumbnail(key, data.revision);
      setSlots((prev) =>
        (prev ?? []).map((s) =>
          s.key === key
            ? {
                ...s,
                status: data.status,
                candidate: data.candidate ?? undefined,
                error: data.error ?? undefined,
              }
            : s
        )
      );
    } catch (err) {
      setSlots((prev) =>
        (prev ?? []).map((s) =>
          s.key === key
            ? {
                ...s,
                status: "failed" as const,
                error: err instanceof Error ? err.message : String(err),
              }
            : s
        )
      );
    }
  }

  function selectThumbnail(key: string) {
    if (!draft) return;
    setDraft({ ...draft, selected_thumbnail_key: key });
  }

  function acceptServerThumbnail(key: string, revision: number) {
    revisionRef.current = revision;
    const baseline = parseSerializedDraft(lastSavedContentRef.current);
    if (baseline) {
      baseline.selected_thumbnail_key = key;
      lastSavedContentRef.current = JSON.stringify(baseline);
    }
    setDraft((current) =>
      current
        ? { ...current, selected_thumbnail_key: key, revision }
        : current
    );
  }

  async function assist(action: string) {
    if (!draft || assistLoading) return;
    const textarea = textareaRef.current;
    const start = textarea?.selectionStart ?? 0;
    const end = textarea?.selectionEnd ?? 0;
    const selected = start !== end ? draft.body_md.slice(start, end) : "";
    if (selected.trim().length < 20) {
      alert("수정할 문단을 20자 이상 드래그해서 선택해주세요.");
      return;
    }
    setAssistLoading(action);
    try {
      const res = await fetch(`/api/drafts/${id}/assist`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, text: selected }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "AI 보조 실패");
      const next = draft.body_md.slice(0, start) + data.result + draft.body_md.slice(end);
      setDraft({ ...draft, body_md: next });
      requestAnimationFrame(() => {
        textarea?.focus();
        textarea?.setSelectionRange(start, start + data.result.length);
      });
    } catch (err) {
      alert(err instanceof Error ? err.message : String(err));
    } finally {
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
    <div className="flex h-screen flex-col bg-zinc-50 dark:bg-zinc-950">
      <header className="border-b bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <div className="mx-auto flex max-w-[1600px] items-center justify-between px-4 py-3">
          <div className="flex items-center gap-3">
            <Link
              href="/"
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-sm text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
            >
              <ArrowLeft className="h-4 w-4" /> 뒤로
            </Link>
            <span className="text-xs text-zinc-400">|</span>
            <span className="text-xs text-zinc-500">{draft.topic_category}</span>
          </div>
          <div className="flex items-center gap-2">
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
              disabled={saving}
              className="inline-flex items-center gap-1 rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
            >
              <Save className="h-3.5 w-3.5" /> {saving ? "저장 중..." : "저장"}
            </button>
            <button
              onClick={startPublish}
              disabled={publishing || !canMoveToReady}
              className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
              title={canMoveToReady ? "발행대기로 보내기 — 메인에서 예약 발행 실행" : "대표 이미지, deterministic 품질, 독립 편집 PASS가 필요합니다."}
            >
              <Send className="h-3.5 w-3.5" /> {publishing ? "처리 중..." : "발행대기로"}
            </button>
          </div>
        </div>
      </header>

      <div className="border-b bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <div className="mx-auto max-w-[1600px] space-y-2 px-4 py-3">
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
          <EditorialPanel
            required={Boolean(draft.editorial_policy_version)}
            detail={editorial}
            currentContent={editorialSnapshot === editorialContent(draft)}
            onReview={startEditorialReview}
            onCancel={cancelEditorialReview}
          />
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

      <main className="mx-auto grid w-full max-w-[1600px] flex-1 grid-cols-1 gap-0 overflow-hidden lg:grid-cols-[1fr_1fr_340px]">
        <section className="overflow-y-auto border-r bg-white p-7 dark:border-zinc-800 dark:bg-zinc-900">
          <article className="prose prose-zinc max-w-none dark:prose-invert prose-headings:tracking-tight prose-p:leading-8 prose-li:leading-8">
            <h1>{draft.title}</h1>
            {/* 발행용 HTML을 그대로 렌더 — 인라인 스타일 포함이라 실제 발행 결과와 동일 */}
            <div dangerouslySetInnerHTML={{ __html: previewHtml }} />
          </article>
        </section>

        <section className="overflow-hidden bg-zinc-50 dark:bg-zinc-950">
          <div className="flex flex-wrap items-center gap-1 border-b bg-white px-3 py-2 text-sm dark:border-zinc-800 dark:bg-zinc-900">
            <span className="mr-1 text-zinc-500">선택 문단 AI 보조</span>
            <AssistButton label="쉽게" action="easy" loading={assistLoading} onClick={assist} />
            <AssistButton label="예시" action="example" loading={assistLoading} onClick={assist} />
            <AssistButton label="표" action="table" loading={assistLoading} onClick={assist} />
            <AssistButton label="자연스럽게" action="humanize" loading={assistLoading} onClick={assist} />
          </div>
          <textarea
            aria-label="본문 Markdown"
            ref={textareaRef}
            value={draft.body_md}
            onChange={(e) => setDraft({ ...draft, body_md: e.target.value })}
            className="h-[calc(100%-45px)] w-full resize-none bg-transparent p-6 text-[15px] leading-8 outline-none"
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
  checks: ContentQualityCheck[];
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
            {ready ? "발행 가능" : "발행 전 확인 필요"}
          </h2>
          <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-300">
            Block {blocks}개 · Warn {warnings}개 · 대표 이미지 {hasThumbnail ? "선택됨" : "필요"}
          </p>
          <p className="mt-1 text-xs font-semibold text-zinc-700 dark:text-zinc-200">
            품질 상태: {qualityState ?? "LEGACY"}
            {qualityState === "RESEARCH_REQUIRED" && ` · ${parseReasons(qualityReasons).join(" / ") || "공식 근거 수집 필요"}`}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <QualityBadge label="Block" value={blocks} tone={blocks > 0 ? "red" : "emerald"} />
          <QualityBadge label="Warn" value={warnings} tone={warnings > 0 ? "amber" : "emerald"} />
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
            <span key={`${check.area}-${check.label}`} className={check.level === "block"
              ? "rounded-full bg-red-100 px-2.5 py-1 text-xs font-medium text-red-800 dark:bg-red-950 dark:text-red-100"
              : "rounded-full bg-amber-100 px-2.5 py-1 text-xs font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-100"}
            >
              {check.label}: {check.detail}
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

function EditorialPanel({
  required,
  detail,
  currentContent,
  onReview,
  onCancel,
}: {
  required: boolean;
  detail: EditorialDetail | null;
  currentContent: boolean;
  onReview: () => void;
  onCancel: () => void;
}) {
  const review = currentContent ? detail?.current : null;
  const running = detail?.job?.status === "pending" || detail?.job?.status === "running";
  const passed = review?.verdict === "PASS";
  return (
    <section className={`rounded-xl border p-4 ${passed ? "border-emerald-200 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950/40" : "border-violet-200 bg-violet-50 dark:border-violet-900 dark:bg-violet-950/30"}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-black">독립 편집 평가 {required ? "필수" : "선택"}</h2>
          <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-300">
            {review
              ? `${review.verdict} · 신뢰도 ${(review.confidence * 100).toFixed(0)}% · ${review.independenceMode === "independent_model" ? "별도 모델" : "새 컨텍스트"}`
              : currentContent ? "평가 없음" : "본문 변경 후 재평가 필요"}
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
