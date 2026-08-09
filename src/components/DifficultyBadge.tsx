import { DIFFICULTY_LABELS } from "@/lib/utils";

function difficultyTooltip(d: number): string {
  if (d === 1) return "입문 — 비전공자도 쉽게 따라올 수 있는 글";
  if (d === 2) return "중급 — 어느 정도 익숙한 독자 대상";
  if (d === 3) return "심화 — 깊이 있는 분석·비교가 필요한 글";
  return "";
}

export function DifficultyBadge({ difficulty }: { difficulty: number }) {
  return (
    <span className="group/diff relative inline-flex shrink-0 cursor-help text-xs">
      {DIFFICULTY_LABELS[difficulty]}
      <span
        role="tooltip"
        className="pointer-events-none absolute right-0 top-full z-20 mt-1.5 w-max max-w-[220px] rounded-md bg-zinc-900 px-2.5 py-1.5 text-[11px] font-normal leading-snug text-white opacity-0 shadow-lg transition-opacity duration-150 group-hover/diff:opacity-100 dark:bg-zinc-100 dark:text-zinc-900"
      >
        {difficultyTooltip(difficulty)}
      </span>
    </span>
  );
}
