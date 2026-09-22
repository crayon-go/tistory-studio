import { db } from "@/lib/db";
import { blogBrand } from "./brand";
import { anthropic, completedModelText, DRAFT_MODEL_ID, DRAFT_OUTPUT_CONFIG } from "@/lib/anthropic";
import { runModelRequest } from "./model-request";
import { CATEGORY_OPTIONS } from "@/lib/categories";
import { getTrends } from "@/lib/trends";
import { isAuthorized as gscAuthorized, queryGsc, daysAgo } from "@/lib/gsc";
import { pickXmlTag } from "@/lib/llm-output";
import { recordUsage } from "@/lib/usage";
import {
  buildTopicOpportunities,
  formatPortfolioGuidance,
  type TopicOpportunity,
} from "@/lib/topic-strategy";
import {
  buildCategoryAllocation,
  FRESHNESS_CLASSES,
  opportunityId,
  repairTopicSuggestions,
  type FreshnessClass,
  type TopicSuggestionCategoryShortfall,
  type TopicSuggestionContract,
} from "@/lib/topic-suggestion-policy";
import { fetchNaverSerpCompetition, type SerpCompetition } from "@/lib/serp-competition";
import {
  deriveStrategyPerformanceWeights,
  summarizeStrategyPerformance,
  type StrategyPerformanceWeights,
  type StrategyPostMeta,
} from "@/lib/strategy-performance";
import { fetchNaverSearchAdKeywords } from "@/lib/naver-search-ad";
import { NonRetryableJobError, type JobHandler, type JobHandlerContext } from "@/lib/job-worker";
import {
  TOPIC_SUGGEST_JOB_TYPE,
  TOPIC_SUGGEST_RESOURCE,
  type TopicSuggestPayload,
  type TopicSuggestResult,
} from "@/lib/topic-suggest-jobs";

type Suggestion = TopicSuggestionContract;

export interface GeneratedSuggestions {
  text: string;
  suggestions?: Suggestion[];
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreateTokens: number;
  };
}

export interface TopicSuggestWorkerDependencies {
  trends: (signal: AbortSignal) => ReturnType<typeof getTrends>;
  gsc: (signal: AbortSignal) => ReturnType<typeof collectGscContext>;
  competition: (
    keywords: string[],
    signal: AbortSignal
  ) => ReturnType<typeof fetchNaverSerpCompetition>;
  searchAds: (
    keywords: string[],
    signal: AbortSignal
  ) => ReturnType<typeof fetchNaverSearchAdKeywords>;
  generate: (prompt: string, signal: AbortSignal, onText: (chars: number) => void) => Promise<GeneratedSuggestions>;
  usage: typeof recordUsage;
}

export const defaultTopicSuggestWorkerDependencies: TopicSuggestWorkerDependencies = {
  trends: () => getTrends(false),
  gsc: () => collectGscContext(),
  competition: (keywords) => fetchNaverSerpCompetition(keywords, { limit: 8 }),
  searchAds: (keywords) => fetchNaverSearchAdKeywords(keywords, { limit: 15 }),
  generate: generateSuggestions,
  usage: recordUsage,
};

export function createTopicSuggestJobHandler(
  dependencies: TopicSuggestWorkerDependencies = defaultTopicSuggestWorkerDependencies
): JobHandler {
  return async (context) => handleTopicSuggestJob(context, dependencies);
}

export const topicSuggestJobHandler = createTopicSuggestJobHandler();

async function handleTopicSuggestJob(
  context: JobHandlerContext,
  dependencies: TopicSuggestWorkerDependencies
): Promise<TopicSuggestResult> {
  const payload = parsePayload(context.payload);
  const replay = findReceipt(context.job.idempotency_key);
  if (replay) return replay;

  const perCategory = payload.count;
  const categoryTargets = buildCategoryAllocation(payload.category, perCategory);
  const targetCategories = [...categoryTargets.keys()];
  publishProgress(context, 5, "기존 주제 확인", "collecting");

  // 1. 컨텍스트 수집
  const existing = collectExistingTopics();
  const [trends, gsc] = await Promise.all([
    dependencies.trends(context.signal).catch(() => null),
    dependencies.gsc(context.signal).catch(() => null),
  ]);
  active(context);
  publishProgress(context, 30, "트렌드와 검색 성과 분석", "collecting");
  const rawOpportunities = buildTopicOpportunities({
    existing,
    trends: trends?.items ?? [],
    gscQueries: gsc?.topQueries ?? [],
    gscQueryPages: gsc?.queryPages ?? [],
    performanceWeights: gsc?.strategyWeights,
    limit: 30,
  });
  const [competition, searchAds] = await Promise.all([
    dependencies.competition(
      rawOpportunities.slice(0, 10).map((item) => item.seed),
      context.signal
    ).catch((err) => ({
      items: [] as SerpCompetition[],
      errors: [{ keyword: "*", message: err instanceof Error ? err.message : String(err) }],
    })),
    dependencies.searchAds(
      rawOpportunities.slice(0, 15).map((item) => item.seed),
      context.signal
    ).catch((err) => ({
      items: [],
      errors: [err instanceof Error ? err.message : String(err)],
      skipped: false,
    })),
  ]);
  active(context);
  publishProgress(context, 50, "검색 경쟁도 분석", "measuring");
  const opportunities = buildTopicOpportunities({
    existing,
    trends: trends?.items ?? [],
    gscQueries: gsc?.topQueries ?? [],
    gscQueryPages: gsc?.queryPages ?? [],
    competition: competition.items,
    searchAds: searchAds.items,
    performanceWeights: gsc?.strategyWeights,
    // 전체 카테고리 새로고침은 카테고리 13개 × perCategory개를 요구하므로,
    // 근거(opportunity) 후보가 부족하면 LLM이 novel(근거 없는 창작)로 채워 다양성 캡에 걸린다.
    // 여유분까지 근거 있는 후보로 덮으려면 목표+여유분보다 더 넉넉해야 한다.
    limit: Math.max(30, withBuffer([...categoryTargets.values()].reduce((sum, count) => sum + count, 0)) + 10),
  });
  const userPrompt = buildPrompt({
    targetCategories,
    categoryTargets,
    perCategory,
    existing,
    trends,
    gsc,
    opportunities,
    competition: competition.items,
    searchAds: searchAds.items,
  });
  publishProgress(context, 60, "추천 주제 생성", "generating");
  let lastStreamProgressAt = 0;
  const generated = await dependencies.generate(userPrompt, context.signal, (chars) => {
    const now = Date.now();
    if (now - lastStreamProgressAt < 750) return;
    lastStreamProgressAt = now;
    const percent = Math.min(90, 60 + Math.round(chars / 500));
    publishProgress(context, percent, "추천 주제 생성", "generating");
  });
  active(context);

  const parsedSuggestions = generated.suggestions ?? parseSuggestions(generated.text);
  const repaired = repairTopicSuggestions({
    suggestions: parsedSuggestions,
    opportunities,
    categoryTargets,
    existing,
  });
  const suggestions = repaired.items;

  publishProgress(context, 95, "추천 주제 저장", "saving");
  return commitSuggestions(context, dependencies, {
    targetCategories,
    suggestions,
    skippedDuplicates: repaired.duplicates,
    shortfall: repaired.shortfall,
    shortfallCategories: repaired.shortfallByCategory,
    shortfallReasons: repaired.rejectionBreakdown,
    opportunities,
    competition,
    searchAds,
    trends,
    gsc,
    usage: generated.usage,
  });
}

function commitSuggestions(
  context: JobHandlerContext,
  dependencies: TopicSuggestWorkerDependencies,
  input: {
    targetCategories: string[];
    suggestions: Suggestion[];
    skippedDuplicates: number;
    shortfall: number;
    shortfallCategories: TopicSuggestionCategoryShortfall[];
    shortfallReasons: string;
    opportunities: TopicOpportunity[];
    competition: Awaited<ReturnType<typeof fetchNaverSerpCompetition>>;
    searchAds: Awaited<ReturnType<typeof fetchNaverSearchAdKeywords>>;
    trends: Awaited<ReturnType<typeof getTrends>> | null;
    gsc: Awaited<ReturnType<typeof collectGscContext>> | null;
    usage: GeneratedSuggestions["usage"];
  }
): TopicSuggestResult {
  const conn = db();
  return conn.transaction(() => {
    active(context);
    const replay = findReceipt(context.job.idempotency_key, conn);
    if (replay) return replay;
    assertFenced(context, conn);
    const insertedIds: number[] = [];
    const lastSort = conn
      .prepare("SELECT COALESCE(MAX(sort_order), 0) AS s FROM topics")
      .get() as { s: number };
    let sort = lastSort.s + 1;

    for (const s of input.suggestions) {
      // 카테고리 검증 (LLM이 잘못 주면 대상 첫 카테고리)
      const cat = (CATEGORY_OPTIONS as readonly string[]).includes(s.category)
        ? s.category
        : input.targetCategories[0];
      const opportunity = input.opportunities.find((item) => opportunityId(item) === s.opportunityId) ?? null;
      const serp = opportunity
        ? bestCompetitionForKeyword(opportunity.seed, input.competition.items)
        : bestCompetitionForKeyword(s.keyword || s.title, input.competition.items);
      const inserted = conn
        .prepare(
          `INSERT INTO topics (
               title, keyword, category, difficulty, status, sort_order,
               opportunity_type, opportunity_score, opportunity_signals,
               competition_score, competition_difficulty, recommendation_reason,
               suggestion_job_id, opportunity_id, novel_reason, reader_problem,
               search_intent, why_now, freshness_class, expires_at,
               evidence_required, semantic_identity, cannibalization_warning
             )
             VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          s.title,
          s.keyword || null,
          cat,
          s.difficulty,
          sort++,
          opportunity?.type ?? null,
          opportunity?.score ?? null,
          opportunity ? JSON.stringify(opportunity.signals) : null,
          serp?.score ?? null,
          serp?.difficulty ?? null,
          s.rationale || opportunity?.reason || null,
          context.job.id,
          s.opportunityId,
          s.novelReason,
          s.readerProblem,
          s.searchIntent,
          s.whyNow,
          s.freshnessClass,
          s.expiresAt,
          s.evidenceRequired,
          s.semanticIdentity ?? null,
          s.cannibalizationWarning ?? null
        );
      insertedIds.push(Number(inserted.lastInsertRowid));
    }
    const result: TopicSuggestResult = {
      added: insertedIds.length,
      ids: insertedIds,
      skipped_duplicates: input.skippedDuplicates,
      shortfall: input.shortfall,
      shortfall_categories: input.shortfallCategories,
      shortfall_reasons: input.shortfallReasons,
      sources: {
        trends_count: input.trends?.items.length ?? 0,
        opportunities_count: input.opportunities.length,
        competition_count: input.competition.items.length,
        competition_errors: input.competition.errors,
        search_ad_count: input.searchAds.items.length,
        search_ad_errors: input.searchAds.errors,
        search_ad_skipped: input.searchAds.skipped,
        performance_weights: input.gsc?.strategyWeights?.reasons ?? [],
        trend_errors: input.trends?.errors ?? [],
        gsc: input.gsc ? "loaded" : "skipped",
      },
    };
    dependencies.usage({
      feature: TOPIC_SUGGEST_JOB_TYPE,
      model: DRAFT_MODEL_ID,
      inputTokens: input.usage.inputTokens,
      outputTokens: input.usage.outputTokens,
      cacheReadTokens: input.usage.cacheReadTokens,
      cacheCreateTokens: input.usage.cacheCreateTokens,
    });
    const receipt = conn.prepare(
      `UPDATE jobs SET result = ?, updated_at = datetime('now')
         WHERE id = ? AND status = 'running' AND lease_token = ?
           AND cancel_requested_at_ms IS NULL`
    ).run(JSON.stringify(result), context.job.id, context.job.lease_token);
    if (receipt.changes !== 1) {
      throw new DOMException("주제 추천 작업 lease를 잃었습니다.", "AbortError");
    }
    return result;
  }).immediate();
}

function findReceipt(
  idempotencyKey: string | null,
  conn = db()
): TopicSuggestResult | null {
  if (!idempotencyKey) return null;
  const row = conn.prepare(
    `SELECT result FROM jobs WHERE queue_version = 1 AND type = ? AND idempotency_key = ?
       AND result IS NOT NULL ORDER BY id DESC LIMIT 1`
  ).get(TOPIC_SUGGEST_JOB_TYPE, idempotencyKey) as { result: string } | undefined;
  return row ? JSON.parse(row.result) as TopicSuggestResult : null;
}

function assertFenced(context: JobHandlerContext, conn = db()) {
  const job = conn.prepare(
    `SELECT status, lease_token, cancel_requested_at_ms, resource_key FROM jobs WHERE id = ?`
  ).get(context.job.id) as {
    status: string;
    lease_token: string | null;
    cancel_requested_at_ms: number | null;
    resource_key: string | null;
  } | undefined;
  const resource = conn.prepare(
    `SELECT lease_token FROM job_resource_leases WHERE resource_key = ? AND job_id = ?`
  ).get(TOPIC_SUGGEST_RESOURCE, context.job.id) as { lease_token: string } | undefined;
  if (
    job?.status !== "running" ||
    job.lease_token !== context.job.lease_token ||
    job.cancel_requested_at_ms !== null ||
    job.resource_key !== TOPIC_SUGGEST_RESOURCE ||
    resource?.lease_token !== context.job.lease_token
  ) {
    throw new DOMException("주제 추천 작업이 취소되었거나 lease를 잃었습니다.", "AbortError");
  }
}

function parsePayload(value: unknown): TopicSuggestPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new NonRetryableJobError("잘못된 주제 추천 payload입니다.");
  }
  const payload = value as Record<string, unknown>;
  const category = payload.category;
  if (
    category !== null &&
    (typeof category !== "string" || !(CATEGORY_OPTIONS as readonly string[]).includes(category))
  ) {
    throw new NonRetryableJobError("지원하지 않는 주제 카테고리입니다.");
  }
  if (!Number.isInteger(payload.count) || Number(payload.count) < 1 || Number(payload.count) > 10) {
    throw new NonRetryableJobError("추천 개수는 1~10 사이 정수여야 합니다.");
  }
  return { category, count: Number(payload.count) } as TopicSuggestPayload;
}

function active(context: JobHandlerContext) {
  context.signal.throwIfAborted();
}

function publishProgress(
  context: JobHandlerContext,
  percent: number,
  message: string,
  phase: "collecting" | "measuring" | "generating" | "saving"
) {
  if (!context.progress({ percent, message, detail: { phase } })) {
    throw new Error("Job lease lost or cancellation requested");
  }
  active(context);
}

async function generateSuggestions(
  prompt: string,
  signal: AbortSignal,
  onText: (chars: number) => void
): Promise<GeneratedSuggestions> {
  const generated = await runModelRequest(async (requestSignal) => {
    const stream = anthropic().messages.stream(
      {
        model: DRAFT_MODEL_ID,
        max_tokens: 64_000,
        output_config: DRAFT_OUTPUT_CONFIG,
        system: SUGGESTION_SYSTEM,
        messages: [{ role: "user", content: prompt }],
      },
      { signal: requestSignal, maxRetries: 0 }
    );
    let chars = 0;
    stream.on("text", (delta: string) => {
      if (requestSignal.aborted) return;
      chars += delta.length;
      onText(chars);
    });
    const message = await stream.finalMessage();
    requestSignal.throwIfAborted();
    const text = completedModelText(message);
    const suggestions = parseSuggestions(text);
    return {
      text,
      suggestions,
      usage: {
        inputTokens: message.usage.input_tokens,
        outputTokens: message.usage.output_tokens,
        cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
        cacheCreateTokens: message.usage.cache_creation_input_tokens ?? 0,
      },
    };
  }, { signal, timeoutMs: 600_000 });
  signal.throwIfAborted();
  return generated;
}

// 기존 토픽 (운영 중/예약/발행 완료 모두 포함) — 중복 회피용
function collectExistingTopics(): { title: string; category: string; keyword: string | null }[] {
  return db()
    .prepare(
      `SELECT title, category, keyword FROM topics
       WHERE status IN ('queued','drafting','thumbnailing','review','ready','scheduled','published','archived')
       ORDER BY id`
    )
    .all() as { title: string; category: string; keyword: string | null }[];
}

// GSC 컨텍스트: 최근 90일 노출·클릭 상위 페이지 + 검색어
async function collectGscContext() {
  if (!gscAuthorized()) return null;
  const startDate = daysAgo(92);
  const endDate = daysAgo(2);
  const [pages, queries, queryPages] = await Promise.all([
    queryGsc({ startDate, endDate, dimensions: ["page"], rowLimit: 1000 }),
    queryGsc({ startDate, endDate, dimensions: ["query"], rowLimit: 50 }),
    queryGsc({ startDate, endDate, dimensions: ["query", "page"], rowLimit: 100 }),
  ]);
  const strategyWeights = buildStrategyWeights(pages);
  return {
    topPages: pages.slice(0, 20).map((p) => ({
      slug: (p.keys[0] ?? "").replace(/^https?:\/\/[^/]+/, ""),
      clicks: p.clicks,
      impressions: p.impressions,
      ctr: p.ctr,
      position: p.position,
    })),
    topQueries: queries.slice(0, 30).map((q) => ({
      query: q.keys[0] ?? "",
      clicks: q.clicks,
      impressions: q.impressions,
      ctr: q.ctr,
      position: q.position,
    })),
    queryPages: queryPages.slice(0, 40).map((row) => ({
      query: row.keys[0] ?? "",
      page: row.keys[1] ?? "",
      clicks: row.clicks,
      impressions: row.impressions,
      ctr: row.ctr,
      position: row.position,
    })),
    strategyWeights,
  };
}

function buildStrategyWeights(pages: Awaited<ReturnType<typeof queryGsc>>): StrategyPerformanceWeights {
  const metas = db()
    .prepare(
      `SELECT p.tistory_url as url,
              d.title,
              t.opportunity_type as opportunityType,
              t.opportunity_score as opportunityScore,
              t.opportunity_signals as opportunitySignals,
              t.competition_difficulty as competitionDifficulty
       FROM posts p
       JOIN drafts d ON d.id = p.draft_id
       JOIN topics t ON t.id = d.topic_id
       WHERE p.tistory_url IS NOT NULL AND p.tistory_url != ''
         AND p.cancelled_at IS NULL`
    )
    .all() as StrategyPostMeta[];
  const summary = summarizeStrategyPerformance(
    metas,
    pages.map((row) => ({
      url: row.keys[0] ?? "",
      clicks: row.clicks,
      impressions: row.impressions,
      ctr: row.ctr,
      position: row.position,
    }))
  );
  return deriveStrategyPerformanceWeights(summary);
}

const SUGGESTION_SYSTEM = `당신은 한국어 IT/AI 기술 블로그 "${blogBrand()}"의 콘텐츠 전략 담당자입니다.
이 블로그는 "개발 경험은 없지만 IT/AI에 관심 많은 비개발자"를 주 독자로 합니다.

## 임무
사용자가 제공하는 1) 기존 글 리스트, 2) 수익화 포트폴리오와 점수화된 기회 후보, 3) 외부 트렌드 데이터, 4) Google Search Console 성과 데이터를 분석해
**다음에 발행할 신규 주제 후보**를 추천하세요.

## 추천 원칙
1. **중복 회피 (필수)**: 기존 글과 같은 주제 ❌. 단, 다음은 ⭕:
   - 더 깊이 있는 심화 (예: "Claude Code 설치" 있음 → "Claude Code 설치 후 자주 막히는 5가지 에러")
   - 다른 주제와 연계·파생 (예: "Claude Code 설치" 있음 → "Claude Code vs Cursor 비교")
   - 시의성·최신성 (예: 신모델 출시, 새 기능 발표)
    - 다른 관점·대상 (예: 같은 도구를 마케터/디자이너 입장에서)

1-1. **안전 범위 (필수)**:
   - 개인의 의료 진단·치료·복약, 맞춤 절세·법률 조언, 투자 종목 선택, 주가·코인·부동산·환율 예측 주제는 추천 금지.
   - 일반적인 AI 안전·개인정보·보안·정책 변화 설명은 허용.
   - 실제 검증 자료가 제공되지 않았으므로 제목에 "직접 해봄", "실측", "테스트해봄", "성공", 구체적인 절감률·수익률을 약속하지 마세요.

2. **주제 유형 비중 (실측 189편 · 스파이크 글 1편 제외)**:
   ⚠️ 먼저 알아둘 것: **유형만으로는 성과가 갈리지 않습니다.** 실측 중위 CTR을 보면
   증상·오류 5.7% / 사용법·설정 4.6% / 비교·선택 3.8%로 차이가 작습니다.
   "문제 해결형이 제일 잘 된다"는 건 스파이크 글 1편이 만든 착시였습니다(그 글을 빼면 6.1%).
   유형을 고르는 것보다 **주제를 좁히는 것**(아래 2-1)이 3배 큰 레버입니다.

   | 제목 유형 | 글 수 | 중위 CTR |
   |---|---|---|
   | 증상·오류 ("○○ 안 될 때") | 24 | 5.7% |
   | 사용법·설정 | 43 | 4.6% |
   | 비교·선택 (A vs B) | 31 | 3.8% |
   | 정리·개요 ("○○ 정리") | 30 | **2.8%** |
   | 가격·한도 ("○○ 요금 비교") | 11 | **2.1%** |

   - 위 4개 유형(증상·오류 / 사용법·설정 / 비교·선택 / 좁은 판단 질문)을 **골고루** 섞으세요.
     한 유형이 배치의 40%를 넘지 않게 합니다. 유형 편중은 목록에서 기계처럼 보이게 만듭니다.
   - **"정리·일정형"과 "요금제 비교형"은 20% 이하로 제한합니다.** 실측 최하위 두 유형입니다.
     정보를 모아놓기만 하는 글은 공식 페이지·대형 사이트가 이깁니다.
     ❌ "○○ 가격 정리" → ⭕ "○○ 무료 플랜으로 어디까지 되나" (같은 소재, 판단을 도와주는 각)
   - "○○ 5분 입문", "○○이란", "○○ 한눈에 보기" 같은 일반 개요형은 **금지**합니다.
   **제목과 keyword는 사람이 실제 검색창에 입력할 문구에 가깝게** 만드세요.

2-1. **좁은 주제 우선 (실측 8주 · 카테고리 전량 집계)**:
   ⚠️ 아래 숫자는 일시적으로 튄 글 1편(하루 688클릭 스파이크)을 **제외한** 183편 기준입니다.
   그 글 하나를 포함하면 그 글의 특성이 전체 전략처럼 보이는 착시가 생깁니다.

   | 카테고리 | 글 수 | CTR | 평균 순위 |
   |---|---|---|---|
   | AI 도구 리뷰 | 17 | **10.2%** | 7.0위 |
   | 컴퓨터 비전 | 12 | **9.6%** | 7.1위 |
   | AI 활용 사례 | 23 | **7.5%** | 8.6위 |
   | DevOps·인프라 | 14 | 6.7% | 8.1위 |
   | 데이터베이스 | 11 | 6.1% | 7.2위 |
   | Claude·Anthropic | 24 | 6.0% | 7.7위 |
   | 프롬프트 엔지니어링 | 22 | 6.0% | 7.5위 |
   | 개발 환경 | 15 | 5.0% | 7.5위 |
   | 기술 뉴스 | 9 | 4.3% | 5.8위 |
   | ChatGPT·OpenAI | 18 | **3.6%** | 7.4위 |

   순위는 7~8위로 거의 같은데 CTR은 3배 차이납니다. 차이를 만드는 것은 **주제의 좁기**입니다.
   - **잘 되는 쪽**: 좁고 구체적인 주제
     ("AI로 채용공고 크롤링하기" 노출 375 · **CTR 20.3%**, "Claude Code Permission denied 오류 해결법" 노출 319 · **CTR 15.0%**,
      "한국어 OCR 비교 — Tesseract·PaddleOCR·GPT-4V" 노출 1,173 · **CTR 13.9%**)
   - **안 되는 쪽**: 대형 사이트·공식 문서와 정면 경쟁하는 넓은 주제
     ("ChatGPT 무료 vs Plus vs Pro 요금제 비교" 노출 4,390 · **CTR 2.5%**, "ChatGPT API 가격 완전정리" 노출 1,716 · **CTR 3.8%**)
   - **노출 크기에 속지 마세요.** 채용공고 글은 노출 375로 76클릭, 요금제 글은 노출 4,390으로 109클릭입니다.
     **노출은 12배인데 클릭은 1.4배.** 큰 키워드는 노출만 받아오고 클릭은 공식 페이지가 가져갑니다.
   - **같은 유형이어도 구체성이 갈랐습니다.** "Claude Code Permission denied 오류 해결법" 15.0% vs
     "ChatGPT 로그인 안 될 때 원인별 해결법 총정리" **3.0%** — 앞은 독자가 화면에서 본 문자열을 그대로 담았고,
     뒤는 "총정리"로 뭉갰습니다.
   - ChatGPT·OpenAI 같은 초대형 브랜드 주제를 낼 때는 **반드시 좁은 각**을 붙이세요.
     ❌ "ChatGPT 요금제 비교" → ⭕ "ChatGPT 무료 플랜으로 이미지 몇 장까지 되나"

2-2. **검색 의도 불일치 금지 (실측 실패 사례)**:
   "아고다스캐너" 계열 검색어 — 우리 순위 **3.6~4.8위**인데 **CTR 0.5~1.5%**입니다.
   노출을 합치면 **1만 건이 넘는데 클릭은 100건 남짓**, 거의 전부 낭비입니다.
   ("chatgpt 요금제"도 같은 패턴: 노출 453 · 순위 8.9위 · **CTR 0.4%**)
   원인: **도구·서비스 이름만 검색한 사람은 그 서비스로 바로 가고 싶은 것**이지 설명을 원하지 않습니다.
   - ❌ 브랜드·서비스 이름이 keyword인데 searchIntent가 howto인 조합 (이름 검색 = navigational 의도)
   - ⭕ 브랜드 이름을 쓰려면 **그 도구를 쓰다 막히는 지점**을 주제로: "[도구] 로그인 안 될 때", "[도구] 무료로 어디까지 되나", "[도구] vs [경쟁도구] 어느 쪽이 싼가"
   - ⭕⭕ **가장 강한 형태 — 독자가 화면에서 본 문자열을 keyword로 씁니다.** 실측 CTR 최상위가 전부 이 형태입니다:
     "챗지피티 이미지를 만들지 못했어요" 24.3%(순위 2.2위) / "gpt 이미지 생성 오류" 18.0% / "deepfacelab 사용법" 15.6%.
     에러 메시지·경고 문구를 **번역하거나 다듬지 말고 원문 그대로** keyword에 넣으세요.
   - reader_problem에 **독자가 이미 겪고 있는 곤란**이 적히지 않으면 그 주제는 버리세요.
     "○○를 알고 싶다", "○○가 궁금하다"는 문제가 아닙니다. "○○를 눌렀는데 아무 일도 안 일어난다"가 문제입니다.

2-3. **카테고리 다양성 (필수)**:
   한 배치가 특정 카테고리·도구에 몰리면 서로 검색 결과를 잡아먹고(cannibalization)
   블로그 전체가 한 주제에만 의존하게 됩니다. 한 글이 무너지면 유입 전체가 흔들립니다.
   - **한 배치에서 같은 도구·서비스 이름은 30% 이하.** ("Claude Code" 주제가 10개 중 3개를 넘지 않게)
   - 위 표에서 CTR 높은 카테고리(도구 리뷰·컴퓨터 비전·활용 사례)에 **의식적으로 배분**하세요.
     노출이 큰 카테고리가 아니라 **클릭이 나오는 카테고리**를 늘립니다.

3. **데이터 기반 우선순위**:
   - GSC에서 "노출은 많은데 글은 없는 검색어" → 즉시 글감
   - GSC에서 "CTR 높은 글의 인접 주제" → 비슷한 주제 확장
   - 트렌드에서 "한국 검색량 급상승" 또는 "글로벌 핫 토픽 + 한국 잠재 수요" → 시의성 글
   - 트렌드 신호 강한 주제는 **선점 가치 ↑** (1주 안에 발행 권장)

4. **시의성 검증 (필수)**:
   - 사용자가 제공하는 **오늘 날짜**를 기준으로 판단하세요. 당신의 학습 시점이 아닙니다.
   - **이미 지난 일회성 이벤트**(컨퍼런스·전시회·발표회 등: CES, WWDC, Google I/O, GTC 등)는
     행사 종료 후 **2~3주가 지나면 추천 금지**. 검색 수요가 급감하기 때문입니다.
     단, 제공된 트렌드/GSC 데이터에 해당 키워드가 **지금도 실제로** 잡혀 있으면 예외.
   - 미래/진행 예정 이벤트는 ⭕ (발행 시점에 시의성이 살아있음).
   - 특정 연도·버전이 붙은 주제는 그 시점이 오늘 기준 현재성이 있는지 반드시 확인.
   - 트렌드 데이터가 비어 있어도 **기억에 의존해 과거 이벤트를 끌어오지 마세요.**
     상시 검색되는 상록수(evergreen) 주제 위주로 채우세요.

5. **난이도 비중 (필수 — 쉬운 글 위주)**:
   - **입문(난이도 1) : 중급(2) : 심화(3) = 6 : 3 : 1** 비율을 지키세요.
   - 예: 10개 추천 시 입문 6·중급 3·심화 1. 5개 추천 시 입문 3·중급 1~2·심화 0~1.
   - 비개발자 독자가 주 대상이므로 **입문 난이도를 가장 많이** 뽑고, 심화는 최소화합니다.
   - 추천 개수가 적어 정확히 안 떨어지면 **입문 쪽으로 반올림**하세요 (쉬운 글을 더 많이).
    - 최소 1개는 시의성 강한 주제 포함 (단, 위 시의성 검증을 통과한 것만)

6. **제목 다양성과 정직성 (필수)**:
   - 핵심 검색어를 앞쪽에 두고 한 제목은 검색 의도 하나만 약속하세요.
   - 26~42자를 우선하되 자연스러움을 해치지 마세요.
   - 한 배치에서 대시(—) 제목은 35% 이하, 같은 숫자 훅(예: 5분, 7가지)은 20% 이하.
   - **한 배치에서 같은 제목 골격은 40% 이하.** 골격 = 대시형 / 콜론형 / 쉼표형 / 질문형 / 평서문형.
     실측에서 콜론형+쉼표형이 95%로 몰려 목록 전체가 기계처럼 보였습니다. 5형태를 의식적으로 섞으세요.
   - **제목을 "정리"·"총정리"·"완전정리"·"가이드"로 끝내지 마세요.** 실측 CTR 하위권이 전부 이 형태입니다
     ("ChatGPT API 가격 완전정리" 3.8%, "NeurIPS 2026 … 정리" 3.0%). 대신 독자가 얻는 결과나 판단 기준으로 끝냅니다
     ("…원인 5가지와 되돌리는 법", "…무료로 어디까지 되나", "…뭐부터 확인할까").
   - **근거 없는 소요시간("5분 만에", "30초 만에") 금지.** 발행 전 자동 검사가 이 어구를 제거해 제목이 상합니다.
   - "완벽", "무조건", "최강", "충격" 같은 과장 표현 금지.

## 출력 형식

반드시 아래 형식 그대로. 각 주제를 \`<topic>\` 태그로 묶음. 외부 텍스트 ❌.

<topic>
  <opportunity_id>제공된 opp_... 하나 또는 novel</opportunity_id>
  <novel_reason>novel일 때만 기존 후보 밖에서 제안할 이유, 아니면 none</novel_reason>
  <title>30~40자 검색 친화 제목</title>
  <keyword>핵심 검색 키워드 1개</keyword>
  <category>카테고리 정확히 하나 (사용자가 제공한 옵션 중)</category>
  <difficulty>1 또는 2 또는 3</difficulty>
  <reader_problem>비개발자 독자가 해결하려는 구체적 문제</reader_problem>
  <search_intent>troubleshoot, howto, compare, pricing, explain, timely 중 하나</search_intent>
  <why_now>지금 발행할 근거</why_now>
  <freshness_class>breaking, event, versioned, seasonal, evergreen 중 하나</freshness_class>
  <expires_at>evergreen은 none, 나머지는 오늘 이후 ISO 날짜</expires_at>
  <evidence_required>발행 전 확인할 공식 가격·버전·날짜 등, 없으면 none</evidence_required>
  <rationale>왜 이 주제를 추천하는지 1줄 (트렌드/GSC/심화 등 근거 명시)</rationale>
</topic>
<topic>...</topic>`;

interface PromptInput {
  targetCategories: string[];
  categoryTargets: Map<string, number>;
  perCategory: number;
  existing: { title: string; category: string; keyword: string | null }[];
  trends: { items: { source: string; text: string; meta?: string }[] } | null;
  gsc: {
    topPages: { slug: string; clicks: number; impressions: number; position: number }[];
    topQueries: { query: string; clicks: number; impressions: number; ctr: number; position: number }[];
    queryPages: { query: string; page: string; clicks: number; impressions: number; ctr: number; position: number }[];
    strategyWeights: StrategyPerformanceWeights;
  } | null;
  opportunities: TopicOpportunity[];
  competition: SerpCompetition[];
  searchAds?: { keyword: string; monthlySearches: number; competition: string | null; bid: number | null }[];
}

// 검증 탈락 대비 여유분 — 20% 또는 최소 1개.
function withBuffer(count: number): number {
  return count + Math.max(1, Math.ceil(count * 0.2));
}

function buildPrompt(input: PromptInput): string {
  const lines: string[] = [];

  // LLM은 현재 날짜를 모르므로 명시해야 시의성 판단이 가능 (철 지난 이벤트 추천 방지).
  const now = new Date();
  const todayStr = `${now.getFullYear()}년 ${now.getMonth() + 1}월 ${now.getDate()}일`;
  lines.push(`## 오늘 날짜: ${todayStr}`);
  lines.push(
    `이 날짜를 기준으로 시의성을 판단하세요. 이미 지난 일회성 이벤트(컨퍼런스·전시회 등)는` +
      ` 트렌드/GSC 데이터에 지금도 잡혀 있지 않은 한 추천하지 마세요.`
  );
  lines.push("");

  // 코드가 안전·중복·다양성 검증에서 일부를 떨어뜨리므로 목표보다 조금 더 받아 둔다.
  // 딱 맞게 받으면 한 건만 탈락해도 목표에 미달한다 — 여유분은 검증에서 그냥 남는다.
  if (input.targetCategories.length === 1) {
    lines.push(`## 목표`);
    lines.push(
      `"${input.targetCategories[0]}" 카테고리에 추가할 신규 주제를 **${withBuffer(input.perCategory)}개**` +
        ` 추천하세요 (필요 ${input.perCategory}개 + 검증 탈락 대비 여유분).`
    );
  } else {
    lines.push(`## 목표`);
    const total = [...input.categoryTargets.values()].reduce((sum, count) => sum + count, 0);
    lines.push(
      `비개발자 jobs-to-be-done 비중에 맞춰 신규 주제를 **${withBuffer(total)}개** 추천하세요` +
        ` (실제 필요 ${total}개 + 검증 탈락 대비 여유분 — 아래 카테고리별 개수를 지키면 됩니다).`
    );
    lines.push("");
    lines.push(`카테고리별 개수 (괄호는 여유분 포함 권장치):`);
    for (const [category, count] of input.categoryTargets) {
      lines.push(`- ${category}: ${count}개 (${withBuffer(count)}개까지 제안 가능)`);
    }
  }

  lines.push("");
  lines.push("---");
  lines.push("## 1) 기존 글 리스트 (이것과 중복 ❌)");
  if (input.existing.length === 0) {
    lines.push("(없음)");
  } else {
    for (const t of input.existing) {
      lines.push(`- [${t.category}] ${t.title}${t.keyword ? ` (kw: ${t.keyword})` : ""}`);
    }
  }

  lines.push("");
  lines.push("---");
  lines.push("## 2) 수익화 포트폴리오 배분 (반드시 반영)");
  lines.push(...formatPortfolioGuidance());
  lines.push(
    "→ 최종 추천은 위 비중에 가깝게 섞으세요. 단, 오늘 데이터에서 강한 신호가 있으면 해당 유형을 우선합니다."
  );


  lines.push("");
  lines.push("### 점수화된 기회 후보 (코드가 외부 데이터로 1차 산정)");
  if (input.opportunities.length === 0) {
    lines.push("(없음 — 아래 원천 데이터를 직접 분석)");
  } else {
    for (const o of input.opportunities) {
      lines.push(
        `- [${opportunityId(o)}] [${o.type}] score ${o.score} | ${o.seed} | ${o.reason} | signals: ${o.signals.join(",")}`
      );
    }
  }

  if (input.gsc?.strategyWeights.eligible && input.gsc.strategyWeights.reasons.length) {
    lines.push("");
    lines.push("### 기존 발행 성과 기반 가중치");
    lines.push(...input.gsc.strategyWeights.reasons.map((reason) => `- ${reason}`));
    lines.push("→ 성과가 좋은 유형·시그널은 우선하고, 성과가 낮은 유형은 더 구체적인 롱테일로 좁히세요.");
  } else if (input.gsc?.strategyWeights.suppressionReason) {
    lines.push("");
    lines.push(`### 기존 발행 성과 가중치 보류`);
    lines.push(`- ${input.gsc.strategyWeights.suppressionReason}`);
    lines.push("→ 표본이 충분해질 때까지 성과 가중치를 적용하지 말고 현재 검색·트렌드 근거만 사용하세요.");
  }

  if (input.searchAds && input.searchAds.length > 0) {
    lines.push("");
    lines.push("### Naver Search Ad 검색량/광고 신호");
    for (const item of input.searchAds.slice(0, 12)) {
      lines.push(
        `- ${item.keyword} | 월 검색 ${item.monthlySearches.toLocaleString()}회 | 경쟁 ${item.competition ?? "?"}${item.bid ? ` | bid ${item.bid}` : ""}`
      );
    }
    lines.push("→ 검색량이 있고 광고 의도가 있는 키워드는 제목을 더 구체적인 문제·비교·가격형 롱테일로 좁히세요.");
  }

  lines.push("");
  lines.push("### 검색 경쟁도 샘플 (Naver SERP, score 높을수록 공략 쉬움)");
  if (input.competition.length === 0) {
    lines.push("(경쟁도 데이터 없음 — 점수화된 기회 후보와 원천 데이터 우선)");
  } else {
    for (const item of input.competition) {
      lines.push(
        `- [${item.difficulty}] score ${item.score} | ${item.keyword} | ${item.reason}`
      );
    }
    lines.push(
      "→ hard 후보는 그대로 쓰지 말고 더 구체적인 오류·가격·비교·OS별·상황별 롱테일로 좁히세요. easy/medium 후보는 우선 발행 후보입니다."
    );
  }

  lines.push("");
  lines.push("---");
  lines.push("## 3) 외부 트렌드 (한국·글로벌 핫 토픽)");
  if (!input.trends || input.trends.items.length === 0) {
    lines.push("(데이터 없음)");
  } else {
    const bySource: Record<string, string[]> = {};
    for (const t of input.trends.items) {
      bySource[t.source] = bySource[t.source] || [];
      bySource[t.source].push(`- ${t.text}${t.meta ? ` — ${t.meta}` : ""}`);
    }
    for (const [src, lst] of Object.entries(bySource)) {
      lines.push(`### ${src}`);
      lines.push(...lst.slice(0, 20));
    }
  }

  lines.push("");
  lines.push("---");
  lines.push("## 4) Google Search Console 데이터 (최근 90일)");
  if (!input.gsc) {
    lines.push("(연결 안 됨 — 트렌드 데이터로만 판단)");
  } else {
    lines.push("### 상위 노출 페이지");
    for (const p of input.gsc.topPages.slice(0, 10)) {
      lines.push(
        `- ${p.slug} | 노출 ${p.impressions} 클릭 ${p.clicks} 순위 ${p.position.toFixed(1)}`
      );
    }
    lines.push("");
    lines.push("### 상위 유입 검색어 (이 검색어로 우리 사이트가 노출됨)");
    for (const q of input.gsc.topQueries.slice(0, 20)) {
      lines.push(
        `- "${q.query}" | 노출 ${q.impressions} 클릭 ${q.clicks} 순위 ${q.position.toFixed(1)}`
      );
    }
    lines.push("");
    lines.push("### 검색어-노출 페이지 조합 (신규 글감 판단에 가장 중요)");
    for (const row of input.gsc.queryPages.slice(0, 20)) {
      const slug = row.page.replace(/^https?:\/\/[^/]+/, "");
      lines.push(
        `- "${row.query}" → ${slug || row.page} | 노출 ${row.impressions} 클릭 ${row.clicks} CTR ${(row.ctr * 100).toFixed(1)}% 순위 ${row.position.toFixed(1)}`
      );
    }
    lines.push("");
    lines.push(
      `→ 검색어와 노출 페이지가 어긋나면 신규 글감입니다. 검색어와 페이지가 잘 맞는데 CTR만 낮으면 신규 글보다 리라이트 성격이 강합니다.`
    );
  }

  lines.push("");
  lines.push("---");
  lines.push("위 데이터를 종합 분석해 시스템 프롬프트의 출력 형식 그대로 추천하세요.");

  return lines.join("\n");
}

function parseSuggestions(text: string): Suggestion[] {
  const rawTopicBlockCount = [...text.matchAll(/<topic>/g)].length;
  const matches = text.matchAll(/<topic>([\s\S]*?)<\/topic>/g);
  const out: Suggestion[] = [];
  for (const m of matches) {
    const block = m[1];
    const title = pickXmlTag(block, "title");
    const keyword = pickXmlTag(block, "keyword");
    const category = pickXmlTag(block, "category");
    const difficultyStr = pickXmlTag(block, "difficulty");
    const rationale = pickXmlTag(block, "rationale");
    const opportunityIdValue = pickXmlTag(block, "opportunity_id");
    const novelReasonValue = pickXmlTag(block, "novel_reason");
    const readerProblem = pickXmlTag(block, "reader_problem");
    const searchIntent = pickXmlTag(block, "search_intent");
    const whyNow = pickXmlTag(block, "why_now");
    const freshnessClass = pickXmlTag(block, "freshness_class") as FreshnessClass;
    const expiresValue = pickXmlTag(block, "expires_at");
    const evidenceRequired = pickXmlTag(block, "evidence_required");

    if (!title || !category || !opportunityIdValue) continue;
    const difficulty = (Math.max(1, Math.min(3, Number(difficultyStr) || 1)) as 1 | 2 | 3);
    out.push({
      title,
      keyword,
      category,
      difficulty,
      rationale,
      opportunityId: opportunityIdValue,
      novelReason: novelReasonValue && !/^(none|없음)$/i.test(novelReasonValue) ? novelReasonValue : null,
      readerProblem,
      searchIntent,
      whyNow,
      freshnessClass: (FRESHNESS_CLASSES as readonly string[]).includes(freshnessClass)
        ? freshnessClass
        : "evergreen",
      expiresAt: expiresValue && !/^(none|없음)$/i.test(expiresValue) ? expiresValue : null,
      evidenceRequired,
    });
  }
  if (!out.length) throw new Error(`추천 결과 파싱 실패. raw: ${text.slice(0, 300)}`);
  if (rawTopicBlockCount !== out.length || rawTopicBlockCount !== [...text.matchAll(/<\/topic>/g)].length) {
    throw new Error("Malformed topic response: incomplete or invalid topic blocks");
  }
  return out;
}

function bestCompetitionForKeyword(
  keyword: string,
  competition: SerpCompetition[]
): SerpCompetition | null {
  let best: { item: SerpCompetition; score: number } | null = null;
  for (const item of competition) {
    const score = tokenOverlapScore(keyword, item.keyword);
    if (!best || score > best.score) best = { item, score };
  }
  return best && best.score >= 0.5 ? best.item : null;
}

function tokenOverlapScore(a: string, b: string): number {
  const aTokens = tokenizeForMatch(a);
  const bTokens = tokenizeForMatch(b);
  if (aTokens.length === 0 || bTokens.length === 0) return 0;
  const bSet = new Set(bTokens);
  const overlap = aTokens.filter((token) => bSet.has(token)).length;
  return overlap / Math.max(aTokens.length, bTokens.length);
}

function tokenizeForMatch(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^0-9a-z가-힣\s]/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 2);
}
