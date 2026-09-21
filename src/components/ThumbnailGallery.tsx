"use client";

import { useEffect, useEffectEvent, useRef } from "react";
import { Download, ImageIcon, RefreshCw, X, ZoomIn } from "lucide-react";
import { extractArticleSections, getBodyImageSectionIndexes } from "@/lib/article-layout";
import {
  type ThumbnailCandidate,
  type SlotKey,
  type SlotState,
  PRIMARY_SLOT,
  SLOT_DEFAULTS,
  SLOT_LABELS,
} from "@/lib/thumbnails-types";

export function ThumbnailSection({
  slots,
  bodyMarkdown,
  loading,
  error,
  onGenerate,
  onCancel,
  onDownload,
  onZoom,
  selectedKey,
  onSelect,
  onRegenerateSlot,
}: {
  slots: SlotState[] | null;
  bodyMarkdown: string;
  loading: boolean;
  error: string | null;
  onGenerate: () => void;
  onCancel?: () => void;
  onDownload: (c: ThumbnailCandidate) => void;
  onZoom: (c: ThumbnailCandidate) => void;
  selectedKey?: string | null;
  onSelect?: (key: string) => void;
  onRegenerateSlot?: (key: SlotKey) => void;
}) {
  // 슬롯 정의 순서로 고정 표시 — 응답 순서에 의존하면 카드가 뒤섞인다.
  const indexes = getBodyImageSectionIndexes(extractArticleSections(bodyMarkdown).length);
  const ordered: SlotState[] = SLOT_DEFAULTS.map((defaults) => {
    const slot = slots?.find((item) => item.key === defaults.key);
    // 표시만 바꾸고 원래 생성 상태/후보는 유지해야 본문이 길어질 때 다시 쓸 수 있다.
    if (defaults.key !== "main" && indexes[defaults.key] === null) {
      return { ...slot, key: defaults.key, status: "failed", error: "해당 없음: 본문 섹션이 3개 이상일 때만 삽화를 생성합니다." };
    }
    if (slot?.status === "failed" && slot.error?.startsWith("해당 없음:")) {
      return { ...slot, error: "아직 생성하지 않았습니다." };
    }
    return slot ?? { key: defaults.key, modelTag: defaults.modelTag, status: "failed" as const, error: "아직 생성하지 않았습니다." };
  });
  const doneCount = ordered.filter((slot) => slot.status === "done").length;
  const applicableCount = ordered.filter((slot) => !slot.error?.startsWith("해당 없음:")).length;

  return (
    <div className="rounded-md border border-zinc-200 bg-zinc-50 p-2.5 dark:border-zinc-700 dark:bg-zinc-800/50">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 text-xs text-zinc-700 dark:text-zinc-300">
          <ImageIcon className="h-3.5 w-3.5" />
          <span className="font-semibold">본문 이미지</span>
          <span className="text-zinc-400">
            · 대표 + 섹션별 선택 삽화
            {slots ? ` · ${doneCount}/${applicableCount} 완료` : ""}
          </span>
        </div>
        <button
          type="button"
          onClick={loading && onCancel ? onCancel : onGenerate}
          disabled={loading && !onCancel}
          className="inline-flex items-center gap-1 rounded-md border border-zinc-300 bg-white px-2 py-0.5 text-[11px] hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
        >
          {loading
            ? onCancel
              ? "생성 취소"
              : "생성 중... (장당 최대 10분)"
            : slots
            ? "다시 생성"
            : "본문 이미지 생성"}
        </button>
      </div>

      {error && (
        <div className="mt-2 rounded-md border border-red-200 bg-red-50 p-2 text-[11px] text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
          {error}
        </div>
      )}

      {slots && (
        <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
          {ordered.map((slot) => (
            <ThumbnailSlotCard
              key={slot.key}
              slot={slot}
              selected={selectedKey === slot.key}
              onDownload={() => slot.candidate && onDownload(slot.candidate)}
              onZoom={() => slot.candidate && onZoom(slot.candidate)}
              onSelect={() => onSelect?.(slot.key)}
              onRegenerate={
                onRegenerateSlot && !loading ? () => onRegenerateSlot(slot.key) : undefined
              }
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ThumbnailSlotCard({
  slot,
  selected,
  onDownload,
  onZoom,
  onSelect,
  onRegenerate,
}: {
  slot: SlotState;
  selected: boolean;
  onDownload: () => void;
  onZoom: () => void;
  onSelect: () => void;
  onRegenerate?: () => void;
}) {
  // 실제 생성에 성공한 모델 기준으로 뱃지 결정. 생성 전(pending)에는 예정 모델(slot.modelTag).
  const actualModel = slot.candidate?.modelTag ?? slot.modelTag;
  const isFallback = slot.candidate?.fallback ?? false;
  const label = SLOT_LABELS[slot.key] ?? slot.key;
  // 대표 이미지는 티스토리가 본문 첫 이미지를 자동 지정하므로 main 슬롯만 후보다.
  const isPrimarySlot = slot.key === PRIMARY_SLOT;
  const notApplicable = slot.error?.startsWith("해당 없음:") ?? false;
  const notGenerated = slot.error === "아직 생성하지 않았습니다.";
  // 기본 모델(gpt-image-2.5) = amber, gpt-image-1.5(폴백) = violet
  const tone =
    actualModel === "gpt-image-1.5"
      ? {
          border: "border-violet-300 dark:border-violet-700",
          badge: "bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-200",
        }
      : {
          border: "border-amber-300 dark:border-amber-600",
          badge: "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200",
        };

  return (
    <div
      className={`group/thumb relative overflow-hidden rounded-md border bg-white shadow-sm dark:bg-zinc-900 ${
        selected ? "ring-2 ring-emerald-500 " + tone.border : tone.border
      }`}
    >
      <div className="border-b border-zinc-200 px-1.5 py-0.5 text-[9px] font-semibold text-zinc-500 dark:border-zinc-700 dark:text-zinc-400">
        {label}
      </div>
      <div className="relative block h-20 w-full bg-zinc-100 dark:bg-zinc-800">
        {slot.status === "done" && slot.candidate ? (
          <>
            <button
              type="button"
              onClick={onZoom}
              aria-label={`${label} 확대`}
              className="block h-full w-full"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={slot.candidate.url}
                alt=""
                className="h-full w-full object-contain"
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/60 opacity-0 transition-opacity group-hover/thumb:opacity-100 group-focus-within/thumb:opacity-100"
              >
                <span className="inline-flex -translate-x-4 items-center justify-center rounded-md bg-white p-1 text-zinc-900">
                  <ZoomIn className="h-3 w-3" />
                </span>
              </span>
            </button>
            <button
              type="button"
              onClick={onDownload}
              aria-label={`${label} 다운로드`}
              className="absolute left-1/2 top-1/2 z-10 inline-flex translate-x-1 -translate-y-1/2 items-center justify-center rounded-md bg-emerald-500 p-1 text-white opacity-0 hover:bg-emerald-600 group-hover/thumb:opacity-100 group-focus-within/thumb:opacity-100"
            >
              <Download className="h-3 w-3" aria-hidden="true" />
            </button>
          </>
        ) : slot.status === "failed" && (notApplicable || notGenerated) ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-1 p-1 text-center text-zinc-500 dark:text-zinc-400">
            <span className="text-[10px] font-medium">{notApplicable ? "해당 없음" : "미생성"}</span>
            <span className="text-[9px]" title={slot.error}>
              {notApplicable ? "본문 섹션 3개 이상일 때 생성" : "아직 생성하지 않았습니다."}
            </span>
            {!notApplicable && onRegenerate && (
              <button type="button" onClick={onRegenerate} className="rounded border px-1.5 py-0.5 text-[9px]">
                생성
              </button>
            )}
          </div>
        ) : slot.status === "failed" ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-red-50 p-1 text-center dark:bg-red-950">
            <span className="text-[10px] font-medium text-red-600 dark:text-red-300">
              {slot.error?.includes("취소") ? "생성 취소됨" : isTimeoutError(slot.error) ? "타임아웃" : "생성 실패"}
            </span>
            {slot.error && (
              <span
                className="line-clamp-2 text-[8px] text-red-500 dark:text-red-400"
                title={slot.error}
              >
                {slot.error.slice(0, 60)}
              </span>
            )}
            {onRegenerate && (
              <button
                type="button"
                onClick={onRegenerate}
                className="mt-1 inline-flex items-center gap-1 rounded-md bg-red-600 px-1.5 py-0.5 text-[9px] font-medium text-white hover:bg-red-700"
              >
                <RefreshCw className="h-2.5 w-2.5" /> 재시도
              </button>
            )}
          </div>
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-zinc-100 dark:bg-zinc-800">
            <div className="h-3 w-3 animate-spin rounded-full border-2 border-zinc-400 border-t-transparent" />
            <span className="text-[9px] text-zinc-500">최대 10분</span>
          </div>
        )}
      </div>
      {!notApplicable && !notGenerated && (actualModel || (slot.status === "done" && slot.candidate)) && (
        <div className="flex flex-wrap items-center justify-center gap-1 px-1 py-0.5">
          {actualModel && (
            <span className={`rounded px-1.5 py-0.5 text-[9px] font-bold ${tone.badge}`}>
              {actualModel}
            </span>
          )}
          {isFallback && (
            <span
              className="rounded bg-orange-100 px-1.5 py-0.5 text-[9px] font-bold text-orange-800 dark:bg-orange-900/40 dark:text-orange-200"
              title="기본 모델(gpt-image-2.5) 실패로 gpt-image-1.5로 생성됨"
            >
              폴백
            </span>
          )}
          {slot.status === "done" && slot.candidate && isPrimarySlot && (
            <button
              type="button"
              onClick={onSelect}
              aria-pressed={selected}
              aria-label={selected ? "대표 이미지 선택됨" : "대표 이미지로 선택"}
              className={`rounded px-1.5 py-0.5 text-[9px] font-bold ${
                selected
                  ? "bg-emerald-500 text-white"
                  : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300"
              }`}
            >
              {selected ? "대표" : "선택"}
            </button>
          )}
          {slot.status === "done" && onRegenerate && (
            <button
              type="button"
              onClick={onRegenerate}
              aria-label={`${label} 다시 생성`}
              className="rounded p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
              title="이 슬롯만 다시 생성"
            >
              <RefreshCw className="h-2.5 w-2.5" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// 타임아웃은 사용자에게 별도로 표시 — preview 이미지 모델이 10분 한도에 걸리는 케이스가 흔했다(gpt-image-2 실측).
function isTimeoutError(msg: string | undefined): boolean {
  if (!msg) return false;
  return /timeout|timed out|aborted|AbortError/i.test(msg);
}

export function ThumbnailLightbox({
  candidate,
  onClose,
  onDownload,
}: {
  candidate: ThumbnailCandidate;
  onClose: () => void;
  onDownload: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const close = useEffectEvent(onClose);

  useEffect(() => {
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        return;
      }
      if (e.key !== "Tab" || !dialogRef.current) return;

      const focusable = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      );
      if (focusable.length === 0) {
        e.preventDefault();
        dialogRef.current.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!dialogRef.current.contains(document.activeElement)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", onKey);
    closeButtonRef.current?.focus();
    return () => {
      window.removeEventListener("keydown", onKey);
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, []);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-6"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="thumbnail-lightbox-title"
        tabIndex={-1}
        className="relative max-h-[90vh] max-w-[90vw]"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="thumbnail-lightbox-title" className="sr-only">
          이미지 미리보기
        </h2>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={candidate.url}
          alt={candidate.altText ?? ""}
          className="max-h-[80vh] max-w-[90vw] rounded-lg object-contain shadow-2xl"
        />
        <div className="mt-3 flex items-center justify-between gap-3 rounded-lg bg-white/95 px-4 py-2.5 dark:bg-zinc-900/95">
          <div className="min-w-0">
            <p className="text-xs text-zinc-600 dark:text-zinc-400">
              주제 기반 대체 설명입니다. 생성 이미지의 실제 내용은 직접 확인해 주세요.
            </p>
            {candidate.modelTag && (
              <div className="flex items-center gap-1.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                {candidate.modelTag}
                {candidate.fallback && (
                  <span
                    className="rounded bg-orange-100 px-1.5 py-0.5 text-[10px] font-bold text-orange-800 dark:bg-orange-900/40 dark:text-orange-200"
                    title="기본 모델(gpt-image-2.5) 실패로 gpt-image-1.5로 생성됨"
                  >
                    폴백
                  </span>
                )}
              </div>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              ref={closeButtonRef}
              type="button"
              onClick={onClose}
              className="inline-flex items-center gap-1 rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-xs hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
            >
              <X className="h-3 w-3" /> 닫기
            </button>
            <button
              type="button"
              onClick={onDownload}
              className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
            >
              <Download className="h-3 w-3" /> 다운로드
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
