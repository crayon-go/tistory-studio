import type { StrategyBucket, StrategyPerformance } from "@/lib/analytics-types";

export function AnalyticsStrategyPerformance({ data }: { data: StrategyPerformance | null }) {
  if (!data) return null;
  const knownTypes = data.byType.filter((row) => row.key !== "unknown");
  const topTypes = knownTypes.length > 0 ? knownTypes.slice(0, 4) : data.byType.slice(0, 4);
  const topSignals = data.bySignal.filter((row) => row.key !== "unknown").slice(0, 6);
  const hasKnown = knownTypes.length > 0 || topSignals.length > 0;

  return (
    <section className="mb-6 overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex flex-col gap-3 border-b bg-zinc-950 px-5 py-5 text-white dark:border-zinc-800 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-emerald-300">Strategy Feedback</p>
          <h2 className="mt-1 text-2xl font-black tracking-tight">전략별 성과</h2>
          <p className="mt-1 text-sm text-zinc-300">
            발행글 {data.totalPosts}개 중 GSC 매칭 {data.matchedPosts}개 · CTR {(data.totals.ctr * 100).toFixed(2)}%
          </p>
          {data.feedback?.suppressionReason && (
            <p className="mt-2 text-xs font-medium text-amber-200">{data.feedback.suppressionReason}</p>
          )}
        </div>
        {!hasKnown && (
          <div className="rounded-xl bg-amber-400/15 px-4 py-2 text-sm font-medium text-amber-100 ring-1 ring-amber-300/30">
            새 전략 메타데이터가 붙은 발행글이 쌓이면 자동 학습이 시작됩니다.
          </div>
        )}
      </div>
      <div className="grid grid-cols-1 gap-4 p-5 lg:grid-cols-[1fr_1fr]">
        <div>
          <h3 className="mb-3 text-base font-bold text-zinc-900 dark:text-zinc-100">유형별 성과</h3>
          <StrategyBucketList rows={topTypes} />
        </div>
        <div>
          <h3 className="mb-3 text-base font-bold text-zinc-900 dark:text-zinc-100">시그널별 성과</h3>
          {topSignals.length > 0 ? (
            <StrategyBucketList rows={topSignals} />
          ) : (
            <div className="rounded-xl border border-dashed border-zinc-300 p-5 text-sm text-zinc-500 dark:border-zinc-700">
              아직 집계 가능한 전략 시그널이 없습니다.
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function StrategyBucketList({ rows }: { rows: StrategyBucket[] }) {
  if (rows.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-zinc-300 p-5 text-sm text-zinc-500 dark:border-zinc-700">
        표시할 성과가 없습니다.
      </div>
    );
  }
  return (
    <div className="space-y-2">
      {rows.map((row) => (
        <div key={row.key} className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-800/70">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="truncate text-sm font-bold text-zinc-900 dark:text-zinc-100">{strategyLabel(row.key)}</div>
              <div className="mt-1 text-xs text-zinc-500">글 {row.posts}개 · 평균 순위 {row.position.toFixed(1)}</div>
            </div>
            <div className="text-right">
              <div className="text-lg font-black tabular-nums text-zinc-950 dark:text-zinc-50">{row.clicks}</div>
              <div className="text-xs text-zinc-500">클릭</div>
            </div>
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-zinc-500">
            <span>노출 {row.impressions.toLocaleString()}</span>
            <span>CTR {(row.ctr * 100).toFixed(1)}%</span>
          </div>
        </div>
      ))}
    </div>
  );
}

function strategyLabel(key: string): string {
  const labels: Record<string, string> = {
    gsc_expand: "GSC 확장형",
    trend_fast: "급상승 선점형",
    longtail_problem: "롱테일 문제해결형",
    comparison_money: "비교/가격형",
    brand_experiment: "실험/브랜드형",
    "gsc:query-page": "GSC 검색어-페이지",
    gsc: "GSC",
    "derived:longtail": "롱테일 파생",
    "serp:easy": "SERP 쉬움",
    "serp:medium": "SERP 보통",
    "serp:hard": "SERP 높음",
    unknown: "기존/미분류",
  };
  return labels[key] ?? key;
}
