import { db, getHarvestMode } from "@/lib/db";
import { enqueueDraftForTopic } from "@/lib/draft-enqueue";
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
import { fetchNaverSearchAdKeywords } from "@/lib/naver-search-ad";
import { listBlogIndex, syncBlogIndex, type BlogIndexRow } from "@/lib/blog-index";
import { ownedQueriesFromGsc, type OwnedQuery } from "@/lib/topic-dedupe";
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
  /** 블로그에 공개된 기술 글 전체 (중복 판정용). 없으면 이 도구로 만든 주제만 비교한다. */
  blogIndex?: (signal: AbortSignal) => Promise<BlogIndexRow[]>;
  /** 추천 커밋과 같은 트랜잭션에서 새 주제의 초안 작업을 등록한다. 없으면 queued로 남는다. */
  enqueueDrafts?: (conn: ReturnType<typeof db>, topicIds: number[]) => number;
}

// 추천 → 초안 → 발행대기까지 자동 진행. 수확 실험 중에는 초안 생성이 잠기므로 후보로만 남긴다.
function enqueueSuggestedDrafts(conn: ReturnType<typeof db>, topicIds: number[]): number {
  if (getHarvestMode()) return 0;
  return topicIds.filter((id) => enqueueDraftForTopic(conn, id).kind === "queued").length;
}

export const defaultTopicSuggestWorkerDependencies: TopicSuggestWorkerDependencies = {
  trends: () => getTrends(false),
  gsc: () => collectGscContext(),
  // 동기화가 실패해도 지난번 색인으로 판정한다 — 색인이 없을 때보다 낫다.
  blogIndex: async (signal) => {
    await syncBlogIndex({ signal }).catch(() => null);
    return listBlogIndex({ techOnly: true });
  },
  competition: (keywords) => fetchNaverSerpCompetition(keywords, { limit: 8 }),
  searchAds: (keywords) => fetchNaverSearchAdKeywords(keywords, { limit: 15 }),
  generate: generateSuggestions,
  usage: recordUsage,
  enqueueDrafts: enqueueSuggestedDrafts,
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
  const [trends, gsc, blogPosts] = await Promise.all([
    dependencies.trends(context.signal).catch(() => null),
    dependencies.gsc(context.signal).catch(() => null),
    dependencies.blogIndex?.(context.signal).catch(() => []) ?? Promise.resolve([]),
  ]);
  active(context);
  const existing = mergeExistingTopics(collectExistingTopics(), blogPosts);
  const ownedQueries = gsc?.ownedQueries ?? [];
  publishProgress(context, 30, "트렌드와 검색 성과 분석", "collecting");
  const rawOpportunities = buildTopicOpportunities({
    existing,
    trends: trends?.items ?? [],
    gscQueries: gsc?.topQueries ?? [],
    gscQueryPages: gsc?.queryPages ?? [],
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
    // 기존 발행 성과 가중치는 적용하지 않는다(2026-09-25). 잘 된 유형·시그널을 더 밀어주면
    // 과거에 한 번 터진 주제의 인접 글만 계속 나온다 — 주제 선정은 외부 트렌드가 주도한다.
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
    ownedQueries,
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
    ownedQueries,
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
    const draftsEnqueued = dependencies.enqueueDrafts?.(conn, insertedIds) ?? 0;
    const result: TopicSuggestResult = {
      added: insertedIds.length,
      ids: insertedIds,
      drafts_enqueued: draftsEnqueued,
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

// 이 도구로 만든 주제 + 블로그에 공개된 글. 같은 글이 양쪽에 있으면 topics 쪽(keyword 보유)을 남긴다.
function mergeExistingTopics(
  topics: { title: string; category: string; keyword: string | null }[],
  blogPosts: BlogIndexRow[]
): { title: string; category: string; keyword: string | null }[] {
  const key = (title: string) => title.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const seen = new Set(topics.map((topic) => key(topic.title)));
  const extra = blogPosts
    .filter((post) => !seen.has(key(post.title)))
    .map((post) => ({ title: post.title, category: post.category, keyword: null }));
  return [...topics, ...extra];
}

// GSC 컨텍스트: 최근 90일 노출·클릭 상위 페이지 + 검색어
async function collectGscContext() {
  if (!gscAuthorized()) return null;
  const startDate = daysAgo(92);
  const endDate = daysAgo(2);
  // 검색어×페이지는 소유 검색어 판정용으로 넉넉히 받는다. 기회 후보·프롬프트에는 상위 40개만 쓴다
  // (5,000행을 기회 후보로 넣으면 과거 검색어 확장이 배치를 덮는다 — 2026-09-25 결정과 반대).
  const [pages, queries, queryPages] = await Promise.all([
    queryGsc({ startDate, endDate, dimensions: ["page"], rowLimit: 1000 }),
    queryGsc({ startDate, endDate, dimensions: ["query"], rowLimit: 50 }),
    queryGsc({ startDate, endDate, dimensions: ["query", "page"], rowLimit: 5000 }),
  ]);
  const ownedQueries: OwnedQuery[] = ownedQueriesFromGsc(
    queryPages.map((row) => ({
      query: row.keys[0] ?? "",
      page: row.keys[1] ?? "",
      impressions: row.impressions,
      position: row.position,
    }))
  );
  return {
    ownedQueries,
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
  };
}

const SUGGESTION_SYSTEM = `당신은 한국어 IT/AI 기술 블로그 "${blogBrand()}"의 콘텐츠 전략 담당자입니다.
이 블로그는 "개발 경험은 없지만 IT/AI에 관심 많은 비개발자"를 주 독자로 합니다.

## 임무
사용자가 제공하는 1) 외부 트렌드 데이터(뉴스·공식 발표·커뮤니티), 2) 점수화된 기회 후보와 포트폴리오,
3) 기존 글 리스트(중복 회피용), 4) Google Search Console 데이터(보조 참고)를 분석해
**지금 사람들이 관심 갖는 화제로 독자를 끌어올 신규 주제 후보**를 추천하세요.

## 추천 원칙
0. **외부 트렌드 우선 · 후킹 (최우선)**:
   이 블로그는 "예전에 잘 된 글의 인접 주제"만 반복하다 유입이 정체됐습니다
   (예: 몇 년 전 유행한 오픈소스 얼굴 합성 도구 글 하나가 사용법·설치 오류·대안 비교로 계속 증식).
   과거 검색 성과는 과거 수요입니다. 새 독자는 **지금 화제인 주제**로 들어옵니다.
   - **배치의 절반 이상은 최근 7일 외부 트렌드(뉴스·공식 발표·커뮤니티)에 근거**해야 합니다.
     rationale에 어느 헤드라인·발표가 근거인지 적으세요.
   - 기존 글의 인접 확장(GSC 확장형)은 **배치의 15% 이하**. 그것도 지금 트렌드에서 살아 있는 주제만.
   - **최근 트렌드에 안 보이는 옛 도구·옛 버전 주제는 GSC 노출이 커도 추천 금지.**
   - 후킹 = 과장이 아니라 **"지금 나한테 해당된다"는 느낌**입니다. 강한 각:
     · 새로 나온 것 + 나에게 의미: "제미나이 영상 생성이 무료로 풀렸다면 어디까지 되나"
     · 바뀐 것 + 내 계정·요금·데이터 영향: "챗GPT에 광고가 붙으면 무료 사용자는 뭐가 달라지나"
     · 화제의 기능 직접 켜기: "화제의 ○○ 기능, 한국 계정에서 켜는 법"
     · 논란·뉴스의 핵심을 비개발자 눈높이로 판단: "○○ 논란, 내 대화 기록은 안전한가"
   - 제목 앞쪽에 **새 이름·새 기능·바뀐 점**을 두세요. 뉴스 제목을 그대로 옮기지 말고
     독자가 할 행동이나 판단으로 바꾸세요. 단순 뉴스 요약 ❌.
   - ⚠️ **"화제라서" 쓰는 글은 금지.** 구글은 "기존 독자를 위해서가 아니라 단지 트렌드라서 쓰는가",
     "많은 주제를 대량으로 만들어 일부라도 걸리길 바라는가"를 검색엔진 우선 콘텐츠의 경고 신호로 봅니다
     (Google Search Central, Creating helpful content). 트렌드 주제는 **이 블로그의 독자(AI 도구를 쓰는 비개발자)가
     이미 쓰는 도구·서비스에 생긴 변화**일 때만 냅니다. 이 블로그와 무관한 화제(일반 IT 기업 실적·인사·주가 등)는 ❌.

1. **중복 회피 (필수)**: 기존 글과 같은 주제 ❌. 기존 글 리스트는 블로그에 공개된 글 전체이고,
   "이미 우리 글이 검색 10위 안에 있는 검색어" 목록과 사실상 같은 keyword는 코드가 자동으로 버립니다. 단, 다음은 ⭕:
   - 더 깊이 있는 심화 (예: "Claude Code 설치" 있음 → "Claude Code 설치 후 자주 막히는 5가지 에러")
   - 다른 주제와 연계·파생 (예: "Claude Code 설치" 있음 → "Claude Code vs Cursor 비교")
   - 시의성·최신성 (예: 신모델 출시, 새 기능 발표)
    - 다른 관점·대상 (예: 같은 도구를 마케터/디자이너 입장에서)

1-1. **안전 범위 (필수)**:
   - 개인의 의료 진단·치료·복약, 맞춤 절세·법률 조언, 투자 종목 선택, 주가·코인·부동산·환율 예측 주제는 추천 금지.
   - 일반적인 AI 안전·개인정보·보안·정책 변화 설명은 허용.
   - 실제 검증 자료가 제공되지 않았으므로 제목에 "직접 해봄", "실측", "테스트해봄", "성공", 구체적인 절감률·수익률을 약속하지 마세요.

2. **주제 유형 비중 (실측 2026-05~09 발행 323편, GSC 90일)**:
   **유형이 성과를 가릅니다.** 글 하나가 30일에 받는 클릭의 중앙값:

   | 제목 유형 | 글 수 | 30일 클릭 중앙값 | 클릭 0 비율 |
   |---|---|---|---|
   | 증상·오류 ("○○ 안 될 때", 에러 문구) | 52 | **7.9** | **10%** |
   | 비교·선택 (A vs B) | 33 | 3.2 | 27% |
   | 사용법·설정 | 69 | 2.1 | 19% |
   | 정리·일정 ("○○ 정리") | 56 | 1.8 | 18% |
   | 가격·한도·무료 범위 | 43 | 1.3 | 23% |
   | 개요·소개 | 70 | 0.9 | 27% |

   - **증상·오류형을 배치의 40~50%로** 잡으세요. 중앙값이 다른 유형의 3~4배이고 묻히는 글이 가장 적습니다.
     트렌드 주제도 이 각으로 바꿀 수 있습니다: "새 기능 ○○가 안 보일 때", "○○ 업데이트 후 생긴 오류".
   - 나머지(비교·선택 / 사용법·설정 / 좁은 판단 질문)는 섞되 한 유형이 40%를 넘지 않게 합니다.
   - **"정리·일정형"과 "가격·한도형"은 20% 이하.** 가격·한도형은 평균만 높습니다 — 크게 터진 2편
     (요금제 비교, 이미지 생성 한도)이 평균을 끌어올렸고, 나머지 대부분은 묻혔습니다.
     정보를 모아놓기만 하는 글은 공식 페이지·대형 사이트가 이깁니다.
     ❌ "○○ 가격 정리" → ⭕ "○○ 무료 플랜으로 어디까지 되나" (같은 소재, 판단을 도와주는 각)
   - "○○ 5분 입문", "○○이란", "○○ 한눈에 보기" 같은 일반 개요형은 **금지**합니다. 실측 최하위입니다.
   **제목과 keyword는 사람이 실제 검색창에 입력할 문구에 가깝게** 만드세요.

2-1. **좁은 검색어 우선 (실측 GSC 90일)**:
   순위가 비슷해도 CTR은 수십 배 차이납니다. 차이를 만드는 것은 **검색어의 좁기**입니다.
   트렌드 주제도 넓게 쓰면("○○ 공개") 언론·공식 페이지에 밀립니다 — 화제 속 **한 지점**을 잡으세요.
   - **같은 서비스, 같은 블로그인데**: "챗지피티 이미지 생성 오류" CTR **19.6%**(2.2위) vs "챗지피티 이미지" **0.1%**(8.4위).
     "gpt 요금제 비교" 6.5%(4.1위) vs "챗지피티 요금제" 0.9%(6.9위).
   - 넓은 검색어는 노출만 받아오고 클릭은 공식 페이지·대형 사이트가 가져갑니다.
     ChatGPT·OpenAI 같은 초대형 브랜드 주제를 낼 때는 **반드시 좁은 각**을 붙이세요.
     ❌ "ChatGPT 요금제 비교" → ⭕ "ChatGPT 무료 플랜으로 이미지 몇 장까지 되나"

2-2. **검색 의도 불일치 금지 (실측)**:
   "아고다스캐너" — 우리 순위 **3.5위**인데 **CTR 1.9%**(노출 1.6만). 같은 순위대 다른 검색어의 절반도 안 됩니다.
   ("chatgpt 요금제"도 같은 패턴: 8.7위 · **CTR 0.6%**)
   원인: **도구·서비스 이름만 검색한 사람은 그 서비스로 바로 가고 싶은 것**이지 설명을 원하지 않습니다.
   - ❌ 브랜드·서비스 이름이 keyword인데 searchIntent가 howto인 조합 (이름 검색 = navigational 의도)
   - ⭕ 브랜드 이름을 쓰려면 **그 도구를 쓰다 막히는 지점**을 주제로: "[도구] 로그인 안 될 때", "[도구] 무료로 어디까지 되나", "[도구] vs [경쟁도구] 어느 쪽이 싼가"
   - ⭕⭕ **가장 강한 형태 — 독자가 화면에서 본 문자열을 keyword로 씁니다.** 실측 CTR 최상위가 전부 이 형태입니다:
     "죄송합니다. 해당 프롬프트는 당사 콘텐츠 정책을 위반할 수 있습니다" **29.0%**(3.3위),
     "죄송합니다. 생성한 이미지가 잠재적인 사기 또는 스캠 활동과 관련된…" **22.7%**, "gpt 이미지 생성 오류" 19.2%.
     에러 메시지·경고 문구를 **번역하거나 다듬지 말고 원문 그대로** keyword에 넣으세요.
   - reader_problem에 **독자가 이미 겪고 있는 곤란**이 적히지 않으면 그 주제는 버리세요.
     "○○를 알고 싶다", "○○가 궁금하다"는 문제가 아닙니다. "○○를 눌렀는데 아무 일도 안 일어난다"가 문제입니다.

2-3. **카테고리 다양성 (필수)**:
   한 배치가 특정 카테고리·도구에 몰리면 서로 검색 결과를 잡아먹고(cannibalization)
   블로그 전체가 한 주제에만 의존하게 됩니다. 한 글이 무너지면 유입 전체가 흔들립니다.
   - **한 배치에서 같은 도구·서비스 이름은 30% 이하.** ("Claude Code" 주제가 10개 중 3개를 넘지 않게)

3. **데이터 우선순위 (위에서부터)**:
   - 여러 헤드라인·출처가 같은 대상을 다룸(화제 헤드라인 N건, 교차 출처) → 최우선 선점 글감 (1주 안에 발행 권장)
   - 국내 뉴스 헤드라인 → 한국 독자가 지금 접하는 화제. 비개발자 행동·판단 각으로 변환
   - 공식 발표·GeekNews·Hacker News → 한국에 아직 설명이 적은 새 기능·새 도구 선점
   - 네이버 검색량 상승 키워드 → 수요 확인용
   - GSC 데이터 → **보조**. "노출은 많은데 대응 글이 없는 검색어"가 **지금 트렌드와도 겹칠 때만** 글감
     (트렌드와 무관한 과거 검색어의 인접 확장은 하지 마세요)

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
   - 트렌드 주제도 입문 눈높이로 씁니다 — "새로 나온 ○○, 처음 켜보는 순서"처럼.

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
  <rationale>왜 이 주제를 추천하는지 1줄 (근거가 된 트렌드 헤드라인·발표를 명시)</rationale>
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
  } | null;
  ownedQueries?: OwnedQuery[];
  opportunities: TopicOpportunity[];
  competition: SerpCompetition[];
  searchAds?: { keyword: string; monthlySearches: number; competition: string | null; bid: number | null }[];
}

// 검증 탈락 대비 여유분 — 20% 또는 최소 1개.
function withBuffer(count: number): number {
  return count + Math.max(1, Math.ceil(count * 0.2));
}

const TREND_SOURCE_LABELS: Record<string, string> = {
  news: "국내 뉴스 헤드라인 (Google News, 최근 3~7일)",
  official: "공식 발표 (OpenAI·Anthropic·Google 등)",
  google: "Google 한국 실시간 검색 트렌드",
  naver: "네이버 검색량 신호",
  geeknews: "GeekNews",
  hackernews: "Hacker News",
};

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
  // 트렌드를 목표 바로 뒤에 둔다 — 기존 글·GSC를 먼저 보여주면 모델이 과거에 잘 된 주제의
  // 인접 글로 기운다(2026-09-25: 몇 년 전 도구 글 하나의 파생 주제가 배치에 반복 등장).
  lines.push("## 1) 외부 트렌드 — 최근 며칠 한국·글로벌 화제 (주제 선정의 1순위 근거)");
  if (!input.trends || input.trends.items.length === 0) {
    lines.push("(데이터 없음)");
  } else {
    const bySource: Record<string, string[]> = {};
    for (const t of input.trends.items) {
      bySource[t.source] = bySource[t.source] || [];
      bySource[t.source].push(`- ${t.text}${t.meta ? ` — ${t.meta}` : ""}`);
    }
    for (const [src, lst] of Object.entries(bySource)) {
      lines.push(`### ${TREND_SOURCE_LABELS[src] ?? src}`);
      // 국내 뉴스는 헤드라인이 곧 한국 독자의 관심사라 더 많이 보여준다.
      lines.push(...lst.slice(0, src === "news" ? 30 : 20));
    }
  }
  lines.push(
    "→ 여러 헤드라인이 같은 대상을 다루면 지금 가장 뜨거운 화제입니다. 배치의 절반 이상을 여기서 뽑고, 뉴스 요약이 아니라 독자가 할 행동·판단으로 바꾸세요."
  );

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
  lines.push("## 3) 기존 글 리스트 (중복 회피용 — 이 목록의 인접 주제를 늘리라는 뜻이 아님)");
  if (input.existing.length === 0) {
    lines.push("(없음)");
  } else {
    for (const t of input.existing) {
      lines.push(`- [${t.category}] ${t.title}${t.keyword ? ` (kw: ${t.keyword})` : ""}`);
    }
  }

  if (input.ownedQueries && input.ownedQueries.length > 0) {
    lines.push("");
    lines.push("### 이미 우리 글이 검색 10위 안에 있는 검색어 (같은 검색어로 새 글 ❌)");
    for (const item of input.ownedQueries.slice(0, 40)) {
      lines.push(
        `- "${item.query}" → ${item.page.replace(/^https?:\/\/[^/]+/, "")} | ${item.position.toFixed(1)}위 노출 ${item.impressions}`
      );
    }
    lines.push(
      "→ 같은 검색어로 새 글을 쓰면 기존 글과 순위를 나눠 먹습니다. keyword·제목이 이 검색어와 사실상 같으면 코드가 자동으로 버립니다." +
        " 이 영역의 새 글은 다른 증상·다른 대상 등 **다른 검색어**를 잡을 때만 내세요."
    );
  }

  lines.push("");
  lines.push("---");
  lines.push("## 4) Google Search Console 데이터 (최근 90일, 보조 참고)");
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
      `→ 과거 수요입니다. 검색어와 노출 페이지가 어긋나고 **지금 트렌드와도 겹칠 때만** 신규 글감으로 쓰세요(배치의 15% 이하).` +
        ` 검색어와 페이지가 잘 맞는데 CTR만 낮으면 신규 글보다 리라이트 성격이 강합니다.`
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
