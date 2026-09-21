import type { StrategyPerformanceWeights } from "./strategy-performance";

export type TopicOpportunityType =
  | "gsc_expand"
  | "trend_fast"
  | "longtail_problem"
  | "comparison_money"
  | "brand_experiment";

export interface ExistingTopicSignal {
  title: string;
  keyword: string | null;
  category: string;
}

export interface TrendSignal {
  source: string;
  text: string;
  meta?: string;
}

export interface GscQuerySignal {
  query: string;
  clicks: number;
  impressions: number;
  ctr?: number;
  position: number;
}

export interface GscQueryPageSignal extends GscQuerySignal {
  page: string;
}

export interface TopicOpportunity {
  seed: string;
  type: TopicOpportunityType;
  score: number;
  reason: string;
  signals: string[];
}

export interface CompetitionSignal {
  keyword: string;
  score: number;
  difficulty: "easy" | "medium" | "hard";
  reason?: string;
}

export interface SearchAdSignal {
  keyword: string;
  monthlySearches: number;
  competition: string | null;
  bid: number | null;
}

export interface LongtailSeed {
  seed: string;
  base: string;
  type: TopicOpportunityType;
  reason: string;
}

export interface TopicPortfolioSlot {
  type: TopicOpportunityType;
  label: string;
  ratio: number;
  guidance: string;
}

// 2026-07 감사 반영 (테크 니치 내에서만):
// - comparison_money 10→20%: 애드센스 CPC가 가장 높은 유형인데 최소 배정이었음
//   (AI 도구 요금제 비교, API 비용 등 테크 키워드 한정)
// - trend_fast 25→15%: 뉴스 정리형은 실측 성과 최하위(글당 ~2클릭).
//   단, 시즌성 일정 정리(컨퍼런스 일정 등)는 실측 최고 효율이므로 가이드에 명시.
export const TOPIC_PORTFOLIO: TopicPortfolioSlot[] = [
  {
    type: "gsc_expand",
    label: "GSC 확장형",
    ratio: 35,
    guidance: "이미 우리 블로그가 노출되는 검색어를 더 정확한 신규 글로 확장",
  },
  {
    type: "longtail_problem",
    label: "롱테일 문제해결형",
    ratio: 25,
    guidance: "경쟁이 낮고 검색 의도가 강한 오류·설치·설정·사용법 키워드 공략",
  },
  {
    type: "comparison_money",
    label: "비교/가격/대안형",
    ratio: 20,
    guidance: "광고 클릭 의도가 강한 가격·비교·대안·추천 키워드 공략 (AI 도구 요금제·API 비용·구독 비교 등)",
  },
  {
    type: "trend_fast",
    label: "급상승 선점형",
    ratio: 15,
    guidance:
      "최근 상승한 모델·도구·정책·가격·장애 이슈를 빠르게 선점. 단순 뉴스 정리 ❌ — 독자가 할 수 있는 행동 중심. 컨퍼런스·행사 일정 정리는 실측 최고 효율이므로 우대",
  },
  {
    type: "brand_experiment",
    label: "실험/브랜드형",
    ratio: 5,
    guidance: "블로그 고유 경험과 재방문 이유를 만드는 자동화·실험형 글",
  },
];

const PROBLEM_RE =
  /(안됨|안 돼|오류|에러|해결|설치|사용법|하는 법|방법|느림|느릴|먹통|권한|command not found|permission denied|not found|failed|fix|troubleshoot)/i;
const MONEY_RE = /(가격|비용|요금|요금제|무료|유료|할인|대안|비교|vs|추천|플랜|구독|API 가격|pricing|alternative)/i;
const TREND_RE = /(출시|공개|업데이트|신기능|발표|정책|장애|인수|논란|베타|preview|release|launch|update)/i;
const BRAND_RE = /(자동화|실험|직접|후기|워크플로우|세팅|운영|블로그|수익화|agent|mcp)/i;
const TECH_AI_RE =
  /(ai|llm|gpt|chatgpt|claude|gemini|openai|anthropic|perplexity|cursor|copilot|windsurf|vscode|visual studio|github|git|docker|kubernetes|cloudflare|ollama|rag|mcp|api|node|npm|python|javascript|typescript|react|next\.?js|go|golang|rust|zig|swift|linux|ubuntu|wsl|terminal|터미널|코딩|개발|프로그래밍|프롬프트|인공지능|생성형|자동화|챗봇|모델|로컬\s*ai|서버|클라우드|데이터베이스|벡터|딥페이크|deepface|구글포토|google photos|이미지\s*ai|컴퓨터\s*제어)/i;

export function classifyOpportunity(text: string, source?: string): TopicOpportunityType {
  if (MONEY_RE.test(text)) return "comparison_money";
  if (PROBLEM_RE.test(text)) return "longtail_problem";
  if (source === "gsc") return "gsc_expand";
  if (TREND_RE.test(text) || source === "google" || source === "naver") return "trend_fast";
  if (BRAND_RE.test(text)) return "brand_experiment";
  return "longtail_problem";
}

export function buildTopicOpportunities(input: {
  existing: ExistingTopicSignal[];
  trends: TrendSignal[];
  gscQueries: GscQuerySignal[];
  gscQueryPages?: GscQueryPageSignal[];
  competition?: CompetitionSignal[];
  searchAds?: SearchAdSignal[];
  performanceWeights?: StrategyPerformanceWeights;
  includeDerived?: boolean;
  limit?: number;
}): TopicOpportunity[] {
  const existingTexts = input.existing.flatMap((t) => [t.title, t.keyword ?? ""]);
  const merged = new Map<string, TopicOpportunity>();

  for (const row of input.gscQueryPages ?? []) {
    const seed = row.query.trim();
    if (!seed) continue;
    if (!isTechAiRelevant(seed)) continue;
    const ctr = row.ctr ?? (row.impressions > 0 ? row.clicks / row.impressions : 0);
    const mismatchBonus = queryPageMismatchScore(seed, row.page, input.existing);
    const gscOpportunity = Math.min(38, row.impressions / 7) + (ctr < 0.02 ? 14 : 4);
    const positionBonus = row.position > 6 && row.position < 35 ? 12 : 4;
    const rawScore = Math.round(
      gscOpportunity + positionBonus + mismatchBonus + intentScore(seed) + authorityScore(seed, existingTexts)
    );
    upsertOpportunity(merged, {
      seed,
      type: "gsc_expand",
      score: capLowVolumeScore(rawScore, row.impressions),
      reason: `GSC query-page: "${shortenPath(row.page)}"에 노출 ${row.impressions}회, CTR ${(ctr * 100).toFixed(1)}%, 평균 ${row.position.toFixed(1)}위${mismatchBonus >= 10 ? ", 정확 대응글 부족" : ""}`,
      signals: ["gsc:query-page"],
    });
  }

  for (const query of input.gscQueries) {
    const seed = query.query.trim();
    if (!seed) continue;
    if (!isTechAiRelevant(seed)) continue;
    const type = "gsc_expand";
    const ctr = query.ctr ?? (query.impressions > 0 ? query.clicks / query.impressions : 0);
    const gscOpportunity = Math.min(35, query.impressions / 8) + (ctr < 0.015 ? 16 : 4);
    const positionBonus = query.position > 8 && query.position < 35 ? 10 : 3;
    const rawScore = Math.round(gscOpportunity + positionBonus + intentScore(seed) + authorityScore(seed, existingTexts));
    upsertOpportunity(merged, {
      seed,
      type,
      score: capLowVolumeScore(rawScore, query.impressions),
      reason: `GSC 노출 ${query.impressions}회, CTR ${(ctr * 100).toFixed(1)}%, 평균 ${query.position.toFixed(1)}위`,
      signals: ["gsc"],
    });
  }

  for (const trend of input.trends) {
    const seed = trend.text.trim();
    if (!seed) continue;
    if (!isTechAiRelevant(seed)) continue;
    const type = classifyOpportunity(seed, trend.source);
    upsertOpportunity(merged, {
      seed,
      type,
      score: Math.round(trendSourceScore(trend) + intentScore(seed) + authorityScore(seed, existingTexts)),
      reason: `${trend.source}${trend.meta ? `: ${trend.meta}` : " 신호"}`,
      signals: [trend.source],
    });
  }

  if (input.includeDerived !== false) {
    const bases = [...merged.values()].slice(0, 20);
    for (const derived of deriveLongtailSeeds(bases.map((item) => item.seed))) {
      if (!isTechAiRelevant(derived.seed)) continue;
      if (merged.has(normalizeSeed(derived.seed))) continue;
      const rawScore = Math.round(30 + intentScore(derived.seed) + authorityScore(derived.seed, existingTexts));
      upsertOpportunity(merged, {
        seed: derived.seed,
        type: derived.type,
        score: Math.min(rawScore, 62),
        reason: derived.reason,
        signals: ["derived:longtail"],
      });
    }
  }

  return applyPerformanceWeights(
    applySearchAdSignals(
      applyCompetitionToOpportunities(
        applyCrossSourceSignals([...merged.values()]),
        input.competition ?? []
      ),
      input.searchAds ?? []
    ),
    input.performanceWeights
  )
    .map((o) => ({ ...o, score: Math.max(0, Math.min(100, o.score)) }))
    .sort((a, b) => b.score - a.score || a.seed.localeCompare(b.seed, "ko"))
    .slice(0, input.limit ?? 25);
}

export function applyCrossSourceSignals(opportunities: TopicOpportunity[]): TopicOpportunity[] {
  const byKey = new Map<string, Set<string>>();
  for (const opportunity of opportunities) {
    const keys = canonicalSignalKeys(opportunity.seed);
    for (const key of keys) {
      const set = byKey.get(key) ?? new Set<string>();
      for (const signal of opportunity.signals) {
        if (!signal.startsWith("derived") && !signal.startsWith("serp") && !signal.startsWith("performance")) {
          set.add(signal);
        }
      }
      byKey.set(key, set);
    }
  }
  return opportunities.map((opportunity) => {
    const best = Math.max(0, ...canonicalSignalKeys(opportunity.seed).map((key) => byKey.get(key)?.size ?? 0));
    if (best < 2) return opportunity;
    const delta = Math.min(12, (best - 1) * 4);
    return {
      ...opportunity,
      score: opportunity.score + delta,
      reason: `${opportunity.reason} / 교차 출처 ${best}개 +${delta}`,
      signals: [...new Set([...opportunity.signals, "cross-source"])],
    };
  });
}

export function applySearchAdSignals(
  opportunities: TopicOpportunity[],
  signals: SearchAdSignal[]
): TopicOpportunity[] {
  if (signals.length === 0) return opportunities;
  return opportunities.map((opportunity) => {
    const match = bestSearchAdMatch(opportunity.seed, signals);
    if (!match) return opportunity;
    let delta = 0;
    if (match.monthlySearches >= 5000) delta += 8;
    else if (match.monthlySearches >= 1000) delta += 5;
    else if (match.monthlySearches >= 200) delta += 2;
    // bid(입찰가)는 애드센스 CPC의 대리지표 — 수익 관점에서 강하게 가중 (감사 반영: +3 → 최대 +10)
    if (match.bid && match.bid >= 2000) delta += 10;
    else if (match.bid && match.bid >= 1000) delta += 6;
    else if (match.bid && match.bid >= 500) delta += 3;
    if (/높|high/i.test(match.competition ?? "")) delta -= 3;
    if (delta === 0) return opportunity;
    return {
      ...opportunity,
      score: opportunity.score + delta,
      reason: `${opportunity.reason} / 검색광고 월 ${match.monthlySearches.toLocaleString()}회${match.bid ? ` · bid ${match.bid}` : ""} (${delta > 0 ? "+" : ""}${delta})`,
      signals: [...new Set([...opportunity.signals, "search-ad"])],
    };
  });
}

export function applyPerformanceWeights(
  opportunities: TopicOpportunity[],
  weights?: StrategyPerformanceWeights
): TopicOpportunity[] {
  if (!weights || weights.eligible === false) return opportunities;
  return opportunities.map((opportunity) => {
    let delta = weights.type[opportunity.type] ?? 0;
    for (const signal of opportunity.signals) delta += weights.signal[signal] ?? 0;
    for (const signal of opportunity.signals) {
      if (signal.startsWith("serp:")) delta += weights.competition[signal.replace("serp:", "")] ?? 0;
    }
    if (delta === 0) return opportunity;
    return {
      ...opportunity,
      score: opportunity.score + delta,
      reason: `${opportunity.reason} / 성과 피드백 ${delta > 0 ? "+" : ""}${delta}`,
      signals: [...new Set([...opportunity.signals, "performance:weighted"])],
    };
  });
}

export function applyCompetitionToOpportunities(
  opportunities: TopicOpportunity[],
  competition: CompetitionSignal[]
): TopicOpportunity[] {
  if (competition.length === 0) return opportunities;
  return opportunities.map((opportunity) => {
    const match = bestCompetitionMatch(opportunity.seed, competition);
    if (!match) return opportunity;
    const delta = Math.round((match.score - 50) * 0.3);
    const difficultyNote = `SERP ${match.difficulty} ${match.score}${match.reason ? ` (${match.reason})` : ""}`;
    return {
      ...opportunity,
      score: opportunity.score + delta,
      reason: `${opportunity.reason} / ${difficultyNote}`,
      signals: [...new Set([...opportunity.signals, `serp:${match.difficulty}`])],
    };
  });
}

export function deriveLongtailSeeds(bases: string[], limit = 60): LongtailSeed[] {
  const out: LongtailSeed[] = [];
  const seen = new Set<string>();
  for (const base of bases) {
    const entity = extractTopicEntity(base);
    if (!entity) continue;
    const templates = longtailTemplatesFor(entity);
    for (const template of templates) {
      const seed = template.seed.trim();
      const key = normalizeSeed(seed);
      if (!seed || key === normalizeSeed(base) || seen.has(key)) continue;
      seen.add(key);
      out.push({
        seed,
        base,
        type: template.type,
        reason: `"${base}" 신호에서 파생한 ${template.label} 롱테일`,
      });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

export function isTechAiRelevant(text: string): boolean {
  return TECH_AI_RE.test(text);
}

export function formatPortfolioGuidance(): string[] {
  return TOPIC_PORTFOLIO.map(
    (slot) => `- ${slot.label} (${slot.ratio}%): ${slot.guidance}`
  );
}

function upsertOpportunity(map: Map<string, TopicOpportunity>, next: TopicOpportunity) {
  const key = normalizeSeed(next.seed);
  const prev = map.get(key);
  if (!prev) {
    map.set(key, next);
    return;
  }
  map.set(key, {
    ...prev,
    type: prev.type === "gsc_expand" ? prev.type : next.type,
    score: Math.max(prev.score, next.score) + 4,
    reason: `${prev.reason} / ${next.reason}`,
    signals: [...new Set([...prev.signals, ...next.signals])],
  });
}

function bestCompetitionMatch(seed: string, competition: CompetitionSignal[]): CompetitionSignal | null {
  let best: { item: CompetitionSignal; score: number } | null = null;
  for (const item of competition) {
    const score = overlapRatio(tokenize(seed), tokenize(item.keyword));
    if (!best || score > best.score) best = { item, score };
  }
  return best && best.score >= 0.5 ? best.item : null;
}

function bestSearchAdMatch(seed: string, signals: SearchAdSignal[]): SearchAdSignal | null {
  // Search Ad returns compacted keywords; keep punctuation that identifies products.
  const canonical = (value: string) => value.normalize("NFC").toLowerCase().replace(/\s+/g, "");
  const exact = signals.find((item) => canonical(item.keyword) === canonical(seed));
  if (exact) return exact;
  const matchTokens = (value: string) => value.normalize("NFC").toLowerCase()
    .replace(/[^0-9a-z가-힣\s+#.-]/g, " ").split(/\s+/).filter((token) => token.length >= 2);
  const tokens = matchTokens(seed);
  let best: { item: SearchAdSignal; score: number } | null = null;
  for (const item of signals) {
    const other = matchTokens(item.keyword);
    if ([...tokens, ...other].some((token) => /[+#.-]/.test(token) && !(tokens.includes(token) && other.includes(token)))) continue;
    const score = overlapRatio(tokens, other);
    if (!best || score > best.score) best = { item, score };
  }
  return best && best.score >= 0.5 ? best.item : null;
}

function canonicalSignalKeys(text: string): string[] {
  const lower = text.toLowerCase();
  const keys: string[] = [];
  const patterns: Array<[string, RegExp]> = [
    ["openai", /openai|chatgpt|gpt-?\d|sora|codex/],
    ["anthropic", /anthropic|claude|opus|sonnet/],
    ["google-ai", /google ai|gemini|notebooklm|veo|ai studio/],
    ["cloudflare", /cloudflare|workers|tunnel|workflow/],
    ["github", /github|copilot|actions/],
    ["huggingface", /hugging ?face|transformers|spaces/],
    ["vscode", /vs ?code|vscode/],
    ["docker", /docker|compose|container/],
    ["rag", /\brag\b|chroma|embedding|vector|벡터/],
  ];
  for (const [key, pattern] of patterns) {
    if (pattern.test(lower)) keys.push(key);
  }
  return keys;
}

function trendSourceScore(trend: TrendSignal): number {
  const meta = trend.meta ?? "";
  const rising = /(급상승|상승|breakout|\+|K\+|M\+)/i.test(meta);
  if (trend.source === "naver") return rising ? 38 : 26;
  if (trend.source === "google") return rising ? 36 : 28;
  if (trend.source === "geeknews") return 24;
  if (trend.source === "hackernews") return 22;
  if (trend.source === "official") return 34;
  return 18;
}

function extractTopicEntity(text: string): string | null {
  const normalized = text.trim().replace(/["'`]/g, "").replace(/\s+/g, " ");
  if (!normalized) return null;
  if (/\.(md|json|ya?ml|ts|tsx|js|jsx)\b/i.test(normalized)) return null;
  if (/claude.*command not found|bash:\s*claude|claude.*npm|claude.*권한/i.test(normalized)) {
    return "Claude Code";
  }

  const known = normalized.match(
    /(Claude Code|Claude Artifacts|Claude|ChatGPT API|ChatGPT|OpenAI|Gemini|Perplexity|Cursor|GitHub Copilot|Copilot|Windsurf|Ollama|LM Studio|Cloudflare Tunnel|Cloudflare|VS Code|vscode|Docker|GitHub Actions|Next\.js|React|TypeScript|Node\.js|npm|RAG|MCP|Chroma|DeepFaceLab|DeepFaceLive|Sora|Runway|NotebookLM|n8n|Zapier|Make)/i
  );
  if (known) return normalizeEntityName(known[1]);

  return null;
}

function normalizeEntityName(entity: string): string {
  const lower = entity.toLowerCase();
  if (lower === "vscode") return "VS Code";
  if (lower === "npm") return "npm";
  return entity.replace(/\bapi\b/i, "API").replace(/\bmcp\b/i, "MCP").replace(/\brag\b/i, "RAG");
}

function longtailTemplatesFor(entity: string): { seed: string; type: TopicOpportunityType; label: string }[] {
  const templates: { seed: string; type: TopicOpportunityType; label: string }[] = [
    { seed: `${entity} 사용법`, type: "longtail_problem", label: "사용법" },
    { seed: `${entity} 설치 오류 해결`, type: "longtail_problem", label: "오류 해결" },
    { seed: `${entity} 안됨 해결`, type: "longtail_problem", label: "문제 해결" },
    { seed: `${entity} 가격`, type: "comparison_money", label: "가격" },
    { seed: `${entity} 대안 비교`, type: "comparison_money", label: "대안 비교" },
  ];

  if (/claude code/i.test(entity)) {
    templates.unshift(
      { seed: "Claude Code command not found 해결", type: "longtail_problem", label: "명령어 오류" },
      { seed: "Claude Code 윈도우 설치", type: "longtail_problem", label: "OS별 설치" },
      { seed: "Claude Code npm 권한 오류", type: "longtail_problem", label: "권한 오류" },
      { seed: "Claude Code Cursor 차이", type: "comparison_money", label: "비교" }
    );
  }
  if (/vs code/i.test(entity)) {
    templates.unshift(
      { seed: "VS Code tab 안됨 해결", type: "longtail_problem", label: "오류 해결" },
      { seed: "VS Code 자동완성 안됨", type: "longtail_problem", label: "오류 해결" },
      { seed: "VS Code 터미널 npm 안됨", type: "longtail_problem", label: "터미널 오류" }
    );
  }
  if (/chatgpt|claude|gemini|openai/i.test(entity)) {
    templates.push(
      { seed: `${entity} 무료 유료 차이`, type: "comparison_money", label: "요금제 비교" },
      { seed: `${entity} API 비용 줄이는 법`, type: "comparison_money", label: "비용 절감" }
    );
  }
  if (/ollama|lm studio|docker|cloudflare|github actions/i.test(entity)) {
    templates.push(
      { seed: `${entity} 초보자 설정`, type: "longtail_problem", label: "초기 설정" },
      { seed: `${entity} 자주 막히는 오류`, type: "longtail_problem", label: "오류 모음" }
    );
  }
  return templates;
}

function intentScore(text: string): number {
  let score = 0;
  if (PROBLEM_RE.test(text)) score += 22;
  if (MONEY_RE.test(text)) score += 20;
  if (TREND_RE.test(text)) score += 12;
  if (/\d|년|월|202\d/.test(text)) score += 5;
  if (text.length >= 8 && text.length <= 32) score += 6;
  return score;
}

function authorityScore(seed: string, existingTexts: string[]): number {
  const seedTokens = tokenize(seed);
  if (seedTokens.length === 0) return 0;
  let best = 0;
  for (const text of existingTexts) {
    const tokens = tokenize(text);
    if (tokens.length === 0) continue;
    const overlap = seedTokens.filter((token) => tokens.includes(token)).length;
    best = Math.max(best, overlap / Math.max(seedTokens.length, 1));
  }
  return Math.round(best * 15);
}

function queryPageMismatchScore(
  query: string,
  page: string,
  existing: ExistingTopicSignal[]
): number {
  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) return 0;
  const pageText = decodeURIComponentSafe(page);
  const path = pageText.replace(/^https?:\/\/[^/]+/, "");
  const hasDescriptivePath = /[a-z가-힣]{3,}/i.test(path);
  const pageTokens = hasDescriptivePath ? tokenize(pageText) : [];
  const pageOverlap = overlapRatio(queryTokens, pageTokens);
  const bestExistingOverlap = Math.max(
    0,
    ...existing.map((topic) => overlapRatio(queryTokens, tokenize(`${topic.title} ${topic.keyword ?? ""}`)))
  );

  if (!hasDescriptivePath) return bestExistingOverlap < 0.35 ? 4 : -4;
  if (pageOverlap < 0.25 && bestExistingOverlap < 0.5) return 18;
  if (pageOverlap < 0.35) return 10;
  if (bestExistingOverlap >= 0.75) return -8;
  return 2;
}

function overlapRatio(baseTokens: string[], otherTokens: string[]): number {
  if (baseTokens.length === 0 || otherTokens.length === 0) return 0;
  const other = new Set(otherTokens);
  const overlap = baseTokens.filter((token) => other.has(token)).length;
  return overlap / baseTokens.length;
}

function capLowVolumeScore(score: number, impressions: number): number {
  if (impressions < 5) return Math.min(score, 42);
  if (impressions < 15) return Math.min(score, 55);
  if (impressions < 40) return Math.min(score, 68);
  return score;
}

function shortenPath(page: string): string {
  const path = page.replace(/^https?:\/\/[^/]+/, "") || page;
  return path.length > 48 ? `${path.slice(0, 45)}...` : path;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeSeed(seed: string): string {
  return seed.toLowerCase().replace(/[\s\-_"'`.,:;()[\]{}]/g, "");
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^0-9a-z가-힣\s]/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 2);
}
