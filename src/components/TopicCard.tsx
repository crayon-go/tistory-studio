"use client";

import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import { Sparkles, Pencil, ExternalLink, X, Square, CalendarClock, Undo2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { categoryUiStyle, subCategory } from "@/lib/categories";
import { DifficultyBadge } from "./DifficultyBadge";
import type { TopicRow, CreatingState } from "@/lib/topic-types";

export function TopicCard({
  topic,
  creating,
  isNew,
  onGenerate,
  onCancel,
  onDelete,
  deleteBlockedReason,
  onRevert,
  selectable,
  selected,
  onToggleSelect,
}: {
  topic: TopicRow;
  creating: CreatingState | null;
  isNew: boolean;
  onGenerate: () => void;
  onCancel: () => void;
  onDelete?: () => void;
  deleteBlockedReason?: string;
  onRevert?: () => void;
  selectable?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
}) {
  const style = categoryUiStyle(topic.category);
  return (
    <div
      className={cn(
        "group relative rounded-lg border border-l-4 bg-white p-3 shadow-sm transition hover:shadow-md dark:border-zinc-800 dark:bg-zinc-900",
        style.cardBorder,
        selected && "ring-2 ring-emerald-500"
      )}
    >
      {(onDelete || deleteBlockedReason) && !creating && (
        <button
          onClick={onDelete}
          disabled={Boolean(deleteBlockedReason)}
          className="absolute right-1 top-1 hidden rounded-md p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 disabled:cursor-not-allowed disabled:opacity-40 group-hover:block dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
          title={deleteBlockedReason ?? "카드 삭제"}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
      <div className="flex items-start justify-between gap-2 pr-5">
        <h3 className="flex items-start gap-1.5 text-sm font-medium leading-snug text-zinc-900 dark:text-zinc-100">
          {selectable && (
            <input
              type="checkbox"
              checked={selected ?? false}
              onChange={onToggleSelect}
              className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-emerald-600"
              title="일괄 초안 생성 선택"
            />
          )}
          <span>
            {isNew && (
              <span className="mr-1.5 inline-flex items-center rounded-md bg-emerald-500 px-1.5 py-0.5 align-middle text-[9px] font-bold uppercase tracking-wider text-white">
                NEW
              </span>
            )}
            {topic.title}
          </span>
        </h3>
        <DifficultyBadge difficulty={topic.difficulty} />
      </div>
      {topic.keyword && (
        <div className="mt-2 flex items-center gap-1.5 text-[11px]">
          <span className="text-zinc-400">🔍 {topic.keyword}</span>
        </div>
      )}
      {topic.status === "queued" && (
        <div className={cn("mt-2 inline-flex max-w-full rounded-md px-2 py-0.5 text-[10px] font-medium", style.badge)} title={topic.category}>
          <span className="truncate">{subCategory(topic.category)}</span>
        </div>
      )}
      {topic.is_stale && (
        <div className="mt-2 inline-flex rounded-md bg-red-100 px-2 py-0.5 text-[10px] font-semibold text-red-700 dark:bg-red-950 dark:text-red-200">
          만료된 후보 · 초안 생성 전 새로고침
        </div>
      )}
      {topic.status === "scheduled" && topic.scheduled_at && (
        <div className="mt-2 flex items-center gap-1 text-[11px] font-medium text-indigo-600 dark:text-indigo-300">
          <CalendarClock className="h-3 w-3" /> {formatSchedule(topic.scheduled_at)} 예약
        </div>
      )}
      <StrategyMeta topic={topic} />
      {creating && <ProgressBar creating={creating} />}
      <div className="mt-3 flex items-center justify-end">
        <CardAction
          topic={topic}
          creating={creating}
          onGenerate={onGenerate}
          onCancel={onCancel}
          onRevert={onRevert}
        />
      </div>
    </div>
  );
}

function StrategyMeta({ topic }: { topic: TopicRow }) {
  if (
    !topic.opportunity_type &&
    topic.opportunity_score == null &&
    !topic.competition_difficulty &&
    !topic.reader_problem &&
    !topic.why_now
  ) {
    return null;
  }
  const signals = parseSignals(topic.opportunity_signals).slice(0, 3);
  const typeLabel = opportunityTypeLabel(topic.opportunity_type);
  const competition = competitionLabel(topic.competition_difficulty);

  return (
    <div className="mt-2 space-y-1.5 rounded-md bg-zinc-50 p-2 text-xs text-zinc-600 dark:bg-zinc-800/60 dark:text-zinc-300">
      <div className="flex flex-wrap items-center gap-1.5">
        {typeLabel && <MetaBadge tone="blue">{typeLabel}</MetaBadge>}
        {topic.opportunity_id === "novel" && <MetaBadge tone="zinc">신규 제안</MetaBadge>}
        {topic.opportunity_score != null && <MetaBadge tone="emerald">점수 {topic.opportunity_score}</MetaBadge>}
        {topic.freshness_class && <MetaBadge tone="zinc">{freshnessLabel(topic.freshness_class)}</MetaBadge>}
        {competition && (
          <MetaBadge tone={competition.tone}>
            경쟁 {competition.label}
            {topic.competition_score != null ? ` ${topic.competition_score}` : ""}
          </MetaBadge>
        )}
      </div>
      {signals.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {signals.map((signal) => (
            <span key={signal} className="rounded bg-white px-1.5 py-0.5 text-[11px] text-zinc-500 ring-1 ring-zinc-200 dark:bg-zinc-900 dark:text-zinc-400 dark:ring-zinc-700">
              {signalLabel(signal)}
            </span>
          ))}
        </div>
      )}
      {topic.recommendation_reason && (
        <p className="line-clamp-2 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
          {topic.recommendation_reason}
        </p>
      )}
      {(topic.reader_problem || topic.why_now) && (
        <p className="line-clamp-2 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
          {topic.reader_problem}{topic.reader_problem && topic.why_now ? " · " : ""}{topic.why_now}
        </p>
      )}
      {topic.cannibalization_warning && (
        <p className="text-[11px] font-medium text-amber-700 dark:text-amber-300">
          중복 주의: {topic.cannibalization_warning}
        </p>
      )}
    </div>
  );
}

function MetaBadge({ tone, children }: { tone: "blue" | "emerald" | "amber" | "red" | "zinc"; children: ReactNode }) {
  const tones = {
    blue: "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-200",
    emerald: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200",
    amber: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200",
    red: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200",
    zinc: "bg-zinc-200 text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200",
  } as const;
  return <span className={cn("rounded px-1.5 py-0.5 text-[11px] font-semibold", tones[tone])}>{children}</span>;
}

function opportunityTypeLabel(type: string | null | undefined): string | null {
  switch (type) {
    case "gsc_expand":
      return "GSC 확장";
    case "trend_fast":
      return "급상승";
    case "longtail_problem":
      return "롱테일";
    case "comparison_money":
      return "비교/가격";
    case "brand_experiment":
      return "실험형";
    default:
      return null;
  }
}

function freshnessLabel(value: string): string {
  const labels: Record<string, string> = {
    breaking: "속보형",
    event: "행사형",
    versioned: "버전형",
    seasonal: "시즌형",
    evergreen: "상록형",
  };
  return labels[value] ?? value;
}

function competitionLabel(difficulty: string | null | undefined): { label: string; tone: "emerald" | "amber" | "red" | "zinc" } | null {
  switch (difficulty) {
    case "easy":
      return { label: "쉬움", tone: "emerald" };
    case "medium":
      return { label: "보통", tone: "amber" };
    case "hard":
      return { label: "높음", tone: "red" };
    default:
      return null;
  }
}

function signalLabel(signal: string): string {
  const labels: Record<string, string> = {
    gsc: "GSC",
    "gsc:query-page": "GSC 페이지",
    "derived:longtail": "파생",
    "serp:easy": "SERP 쉬움",
    "serp:medium": "SERP 보통",
    "serp:hard": "SERP 높음",
    google: "Google",
    naver: "Naver",
    geeknews: "GeekNews",
    hackernews: "HN",
  };
  return labels[signal] ?? signal;
}

function parseSignals(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return value.split(",").map((item) => item.trim()).filter(Boolean);
  }
}

function ProgressBar({ creating }: { creating: CreatingState }) {
  const [now, setNow] = useState(() => nowMs());

  useEffect(() => {
    const timer = setInterval(() => setNow(nowMs()), 500);
    return () => clearInterval(timer);
  }, []);

  const elapsed = (now - creating.startedAt) / 1000;

  if (creating.phase === "thumbnailing") {
    const total = Math.max(1, creating.thumbsTotal);
    const completed = creating.thumbsDone + creating.thumbsFailed;
    const ratio = Math.min(0.99, completed / total);
    return (
      <div className="mt-3 space-y-1">
        <div className="flex items-center justify-between gap-2 text-[10px] text-zinc-500">
          <span className="tabular-nums">
            {elapsed.toFixed(0)}초 · 썸네일 {completed}/{total}
            {creating.thumbsFailed > 0 && (
              <span className="ml-1 text-red-500">
                (실패 {creating.thumbsFailed})
              </span>
            )}
          </span>
          <span className="tabular-nums">{Math.floor(ratio * 100)}%</span>
        </div>
        <div className="h-1 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
          <div
            className="h-full bg-violet-400 transition-all duration-300"
            style={{ width: `${ratio * 100}%` }}
          />
        </div>
      </div>
    );
  }

  const sinceLastToken = (now - creating.lastTokenAt) / 1000;

  // 진척도 계산:
  // - 실제 토큰 기반이 가장 정확. estimatedTotal=5000 기준.
  // - 토큰이 아직 안 흘러왔을 때만 시간 기반(0~50초 → 0~30%)으로 살짝 채움.
  const tokenRatio = creating.outputTokens / creating.estimatedTotal;
  const initialTimeRatio =
    creating.outputTokens === 0 ? Math.min(0.3, elapsed / 50) : 0;
  const displayRatio = Math.min(0.99, Math.max(initialTimeRatio, tokenRatio));

  const tokensPerSecond = elapsed > 1 ? creating.outputTokens / elapsed : 0;

  // stall 감지: 마지막 토큰 이후 15초 이상 침묵 OR 30초+에 토큰 0
  const stalled =
    creating.phase === "drafting" &&
    ((creating.outputTokens > 0 && sinceLastToken > 15) ||
      (creating.outputTokens === 0 && elapsed > 30));

  // 매우 느림: tps < 10 (보통 30~50)
  const verySlow =
    creating.phase === "drafting" &&
    creating.outputTokens > 100 &&
    tokensPerSecond < 10 &&
    elapsed > 20;

  return (
    <div className="mt-3 space-y-1">
      <div className="flex items-center justify-between gap-2 text-[10px] text-zinc-500">
        <span className="tabular-nums">
          {elapsed.toFixed(0)}초{creating.phase === "humanizing" ? " · 본문 윤문 중" : ""}
          {creating.outputTokens > 0 && (
            <>
              {" · "}
              {creating.outputTokens.toLocaleString()}토큰
              {tokensPerSecond > 0 && (
                <span className="ml-1 text-zinc-400">
                  ({tokensPerSecond.toFixed(0)} tps)
                </span>
              )}
            </>
          )}
        </span>
        <span className="tabular-nums">{Math.floor(displayRatio * 100)}%</span>
      </div>
      <div className="h-1 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
        <div
          className={cn(
            "h-full transition-all duration-300",
            stalled ? "bg-red-400" : verySlow ? "bg-orange-400" : "bg-amber-400"
          )}
          style={{ width: `${displayRatio * 100}%` }}
        />
      </div>
      {(stalled || verySlow) && (
        <p
          className={cn(
            "text-[10px]",
            stalled
              ? "text-red-600 dark:text-red-400"
              : "text-orange-600 dark:text-orange-400"
          )}
        >
          {stalled
            ? `응답이 ${sinceLastToken.toFixed(0)}초간 멈췄어요. Bedrock 부하 가능성. 취소 후 재시도하거나 좀 더 기다려보세요.`
            : "Bedrock 응답이 평소보다 느립니다 (정상 30~50 tps). 그대로 기다려도 되고 취소 후 재시도해도 됩니다."}
        </p>
      )}
    </div>
  );
}

function nowMs(): number {
  return Date.now();
}

// 예약 일시 표시: "6/2 08:13"
function formatSchedule(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 같은 위치에서 status에 따라 버튼만 변하도록 분리.
function CardAction({
  topic,
  creating,
  onGenerate,
  onCancel,
  onRevert,
}: {
  topic: TopicRow;
  creating: CreatingState | null;
  onGenerate: () => void;
  onCancel: () => void;
  onRevert?: () => void;
}) {
  if (topic.status === "queued" && topic.is_stale) {
    return <span className="text-[11px] font-medium text-red-600 dark:text-red-300">만료됨</span>;
  }
  const isThumbPhase =
    creating?.phase === "thumbnailing" || topic.status === "thumbnailing";
  const isDraftPhase =
    creating?.phase === "drafting" || creating?.phase === "humanizing" || topic.status === "drafting";

  if (creating) {
    const label = creating.cancelRequested
      ? "취소 중"
      : isThumbPhase
        ? "썸네일 생성 중"
        : creating.phase === "humanizing"
          ? "본문 윤문 중"
          : "초안 작성 중";
    return (
      <button
        onClick={onCancel}
        disabled={creating.cancelRequested}
        className={cn(
          "group/cancel inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium transition hover:bg-red-100 hover:text-red-800 dark:hover:bg-red-900/40 dark:hover:text-red-200",
          isThumbPhase
            ? "bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-200"
            : "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200"
        )}
        title={creating.cancelRequested ? "취소 요청을 처리하고 있습니다." : "클릭하면 취소"}
      >
        <Sparkles className="h-3 w-3 animate-pulse group-hover/cancel:hidden" />
        <Square className="hidden h-3 w-3 group-hover/cancel:block" />
        <span className="group-hover/cancel:hidden">{label}</span>
        <span className="hidden group-hover/cancel:inline">취소</span>
      </button>
    );
  }

  // 초기 작업 목록이 아직 투영되지 않았거나 다른 세션에서 시작한 작업인 경우.
  if (isThumbPhase || isDraftPhase) {
    const label = isThumbPhase ? "썸네일 생성 중" : "초안 작성 중";
    return (
      <span
        className={cn(
          "inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium",
          isThumbPhase
            ? "bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-200"
            : "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200"
        )}
        title="다른 세션에서 진행 중. 새로고침으로 상태 확인."
      >
        <Sparkles className="h-3 w-3 animate-pulse" />
        {label}
      </span>
    );
  }

  if (topic.status === "queued") {
    return (
      <button
        onClick={onGenerate}
        className="inline-flex items-center gap-1 rounded-md bg-black px-2.5 py-1 text-[11px] font-medium text-white hover:bg-zinc-800 dark:bg-white dark:text-black"
      >
        <Sparkles className="h-3 w-3" /> 초안 생성
      </button>
    );
  }

  if (topic.status === "review" && topic.draft_id) {
    return (
      <Link
        href={`/edit/${topic.draft_id}`}
        className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-blue-700"
      >
        <Pencil className="h-3 w-3" /> 검수
      </Link>
    );
  }

  if (topic.status === "ready" && topic.draft_id) {
    return (
      <Link
        href={`/edit/${topic.draft_id}`}
        className="inline-flex items-center gap-1 rounded-md bg-emerald-100 px-2.5 py-1 text-[11px] font-medium text-emerald-800 hover:bg-emerald-200 dark:bg-emerald-900/40 dark:text-emerald-200"
        title="발행대기 — 메인의 '예약 발행 실행'으로 등록. 클릭하면 다시 검수."
      >
        <Pencil className="h-3 w-3" /> 발행대기
      </Link>
    );
  }

  if (topic.status === "scheduled" && topic.draft_id) {
    return (
      <div className="flex items-center gap-1">
        {onRevert && (
          <button
            onClick={onRevert}
            className="inline-flex items-center gap-1 rounded-md border border-zinc-300 px-2 py-1 text-[11px] font-medium text-zinc-600 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800"
            title="발행대기로 되돌리기 (티스토리 예약글은 직접 삭제)"
          >
            <Undo2 className="h-3 w-3" /> 되돌리기
          </button>
        )}
        <Link
          href={`/edit/${topic.draft_id}`}
          className="inline-flex items-center gap-1 rounded-md border border-indigo-300 px-2.5 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-50 dark:border-indigo-700 dark:text-indigo-300 dark:hover:bg-indigo-900/30"
        >
          <CalendarClock className="h-3 w-3" /> 예약됨
        </Link>
      </div>
    );
  }

  if (topic.status === "published" && topic.draft_id) {
    return (
      <Link
        href={`/edit/${topic.draft_id}`}
        className="inline-flex items-center gap-1 rounded-md border border-zinc-300 px-2.5 py-1 text-[11px] font-medium text-zinc-600 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800"
      >
        <ExternalLink className="h-3 w-3" /> 보기
      </Link>
    );
  }

  return null;
}
