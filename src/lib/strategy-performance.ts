export interface StrategyPostMeta {
  url: string;
  title: string | null;
  opportunityType: string | null;
  opportunityScore: number | null;
  opportunitySignals: string | null;
  competitionDifficulty: string | null;
}

export interface StrategyGscMetric {
  url: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export interface StrategyPerformanceBucket {
  key: string;
  posts: number;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export interface StrategyPerformanceSummary {
  totalPosts: number;
  matchedPosts: number;
  eligiblePosts: number;
  eligibleImpressions: number;
  attributionCoverage: number;
  totals: Omit<StrategyPerformanceBucket, "key" | "posts">;
  byType: StrategyPerformanceBucket[];
  bySignal: StrategyPerformanceBucket[];
  byCompetition: StrategyPerformanceBucket[];
}

export interface StrategyPerformanceWeights {
  type: Record<string, number>;
  signal: Record<string, number>;
  competition: Record<string, number>;
  reasons: string[];
  eligible: boolean;
  suppressionReason: string | null;
  eligiblePosts: number;
  eligibleImpressions: number;
  attributionCoverage: number;
}

interface Accumulator {
  postKeys: Set<string>;
  clicks: number;
  impressions: number;
  positionWeighted: number;
}

export function summarizeStrategyPerformance(
  metas: StrategyPostMeta[],
  metrics: StrategyGscMetric[]
): StrategyPerformanceSummary {
  const metricByUrl = new Map(metrics.map((metric) => [normalizeUrl(metric.url), metric]));
  const totals: Accumulator = emptyAcc();
  const byType = new Map<string, Accumulator>();
  const bySignal = new Map<string, Accumulator>();
  const byCompetition = new Map<string, Accumulator>();
  let matchedPosts = 0;
  let eligiblePosts = 0;
  let eligibleImpressions = 0;

  for (const meta of metas) {
    const metric = metricByUrl.get(normalizeUrl(meta.url));
    if (!metric) continue;
    matchedPosts++;
    if (meta.opportunityType) {
      eligiblePosts++;
      eligibleImpressions += metric.impressions;
    }
    addMetric(totals, meta.url, metric);
    addMetric(bucket(byType, meta.opportunityType ?? "unknown"), meta.url, metric);
    for (const signal of parseSignals(meta.opportunitySignals)) {
      addMetric(bucket(bySignal, signal), meta.url, metric);
    }
    addMetric(bucket(byCompetition, meta.competitionDifficulty ?? "unknown"), meta.url, metric);
  }

  return {
    totalPosts: metas.length,
    matchedPosts,
    eligiblePosts,
    eligibleImpressions,
    attributionCoverage: matchedPosts > 0 ? eligiblePosts / matchedPosts : 0,
    totals: finalize("total", totals),
    byType: finalizeMap(byType),
    bySignal: finalizeMap(bySignal),
    byCompetition: finalizeMap(byCompetition),
  };
}

export function deriveStrategyPerformanceWeights(
  summary: StrategyPerformanceSummary,
  opts?: {
    minPosts?: number;
    minImpressions?: number;
    minEligiblePosts?: number;
    minEligibleImpressions?: number;
    minAttributionCoverage?: number;
  }
): StrategyPerformanceWeights {
  const minPosts = opts?.minPosts ?? 3;
  const minImpressions = opts?.minImpressions ?? 80;
  const baselineCtr = summary.totals.ctr;
  const minEligiblePosts = opts?.minEligiblePosts ?? 10;
  const minEligibleImpressions = opts?.minEligibleImpressions ?? 500;
  const minAttributionCoverage = opts?.minAttributionCoverage ?? 0.6;
  const reasons: string[] = [];
  const suppressionReason = summary.eligiblePosts < minEligiblePosts
    ? `성과 가중치 보류: 전략 메타 글 ${summary.eligiblePosts}/${minEligiblePosts}개`
    : summary.eligibleImpressions < minEligibleImpressions
      ? `성과 가중치 보류: 전략 메타 노출 ${summary.eligibleImpressions}/${minEligibleImpressions}회`
      : summary.attributionCoverage < minAttributionCoverage
        ? `성과 가중치 보류: 메타 귀속률 ${(summary.attributionCoverage * 100).toFixed(0)}%/${(minAttributionCoverage * 100).toFixed(0)}%`
        : null;
  const weights: StrategyPerformanceWeights = {
    type: {},
    signal: {},
    competition: {},
    reasons,
    eligible: suppressionReason === null,
    suppressionReason,
    eligiblePosts: summary.eligiblePosts,
    eligibleImpressions: summary.eligibleImpressions,
    attributionCoverage: summary.attributionCoverage,
  };
  if (suppressionReason) {
    reasons.push(suppressionReason);
    return weights;
  }

  applyBucketWeights("type", summary.byType, weights.type, weights.reasons, baselineCtr, minPosts, minImpressions);
  applyBucketWeights("signal", summary.bySignal, weights.signal, weights.reasons, baselineCtr, minPosts, minImpressions);
  applyBucketWeights("competition", summary.byCompetition, weights.competition, weights.reasons, baselineCtr, minPosts, minImpressions);
  return weights;
}

function applyBucketWeights(
  label: "type" | "signal" | "competition",
  buckets: StrategyPerformanceBucket[],
  target: Record<string, number>,
  reasons: string[],
  baselineCtr: number,
  minPosts: number,
  minImpressions: number
) {
  if (baselineCtr <= 0) return;
  for (const bucket of buckets) {
    if (bucket.key === "unknown") continue;
    if (bucket.posts < minPosts || bucket.impressions < minImpressions) continue;
    const ratio = bucket.ctr / baselineCtr;
    let weight = 0;
    if (ratio >= 1.5) weight = 8;
    else if (ratio >= 1.25) weight = 5;
    else if (ratio <= 0.5) weight = -6;
    else if (ratio <= 0.75) weight = -3;
    if (weight === 0) continue;
    target[bucket.key] = weight;
    reasons.push(`${label}:${bucket.key} ${weight > 0 ? "+" : ""}${weight} (CTR ${(bucket.ctr * 100).toFixed(1)}%, 기준 ${(baselineCtr * 100).toFixed(1)}%)`);
  }
}

function bucket(map: Map<string, Accumulator>, key: string): Accumulator {
  const existing = map.get(key);
  if (existing) return existing;
  const acc = emptyAcc();
  map.set(key, acc);
  return acc;
}

function emptyAcc(): Accumulator {
  return { postKeys: new Set(), clicks: 0, impressions: 0, positionWeighted: 0 };
}

function addMetric(acc: Accumulator, url: string, metric: StrategyGscMetric) {
  acc.postKeys.add(normalizeUrl(url));
  acc.clicks += metric.clicks;
  acc.impressions += metric.impressions;
  acc.positionWeighted += metric.position * metric.impressions;
}

function finalize(key: string, acc: Accumulator): StrategyPerformanceBucket {
  return {
    key,
    posts: acc.postKeys.size,
    clicks: acc.clicks,
    impressions: acc.impressions,
    ctr: acc.impressions > 0 ? acc.clicks / acc.impressions : 0,
    position: acc.impressions > 0 ? acc.positionWeighted / acc.impressions : 0,
  };
}

function finalizeMap(map: Map<string, Accumulator>): StrategyPerformanceBucket[] {
  return [...map.entries()]
    .map(([key, acc]) => finalize(key, acc))
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions || a.key.localeCompare(b.key));
}

function normalizeUrl(url: string): string {
  return url.replace(/\/$/, "");
}

function parseSignals(value: string | null): string[] {
  if (!value) return ["unknown"];
  try {
    const parsed = JSON.parse(value) as unknown;
    const signals = Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
    return signals.length > 0 ? signals : ["unknown"];
  } catch {
    const signals = value.split(",").map((item) => item.trim()).filter(Boolean);
    return signals.length > 0 ? signals : ["unknown"];
  }
}
