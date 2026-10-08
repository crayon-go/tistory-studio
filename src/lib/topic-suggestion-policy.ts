import { CATEGORY_OPTIONS } from "./categories";
import {
  analyzeTopicSimilarity,
  findOwnedQuery,
  semanticTopicIdentity,
  type OwnedQuery,
  type TopicIdentity,
} from "./topic-dedupe";
import type { TopicOpportunity } from "./topic-strategy";

export const FRESHNESS_CLASSES = [
  "breaking",
  "event",
  "versioned",
  "seasonal",
  "evergreen",
] as const;

export type FreshnessClass = (typeof FRESHNESS_CLASSES)[number];

export interface TopicSuggestionContract extends TopicIdentity {
  category: string;
  difficulty: 1 | 2 | 3;
  rationale?: string;
  opportunityId: string;
  novelReason: string | null;
  readerProblem: string;
  searchIntent: string;
  whyNow: string;
  freshnessClass: FreshnessClass;
  expiresAt: string | null;
  evidenceRequired: string;
  semanticIdentity?: string;
  cannibalizationWarning?: string | null;
}

export interface TopicSuggestionCategoryShortfall {
  category: string;
  target: number;
  selected: number;
  candidates: number;
}

export interface TopicSuggestionRepairResult {
  items: TopicSuggestionContract[];
  /** 검증·다양성 캡·여유분 초과로 최종 선택되지 않은 후보 수 */
  rejected: number;
  /** 그중 중복 때문에 버려진 수 */
  duplicates: number;
  /** 목표 대비 부족분 (0이면 목표를 채웠다) */
  shortfall: number;
  shortfallByCategory: TopicSuggestionCategoryShortfall[];
  /** 부족을 설명하는 탈락 원인 요약 (여유분 초과는 제외) */
  rejectionBreakdown: string;
}

// 배치를 살릴 최소선. 예전에는 "정확히 N개"를 요구해서 39개 중 38개가 통과해도
// 전체를 버렸다 — 통과한 38개와 생성 비용까지 같이 날아갔다. 지금은 이 비율만
// 넘기면 받고 부족분을 보고하며, 미달일 때만 예외로 올려 원인을 보여준다.
const MIN_FILL_RATIO = 0.6;

// 2026-10-09 재배분 — 예전 비중은 성과와 거꾸로였다(실측 2026-05~09 발행 글, 글당 30일 클릭 중앙값):
// ChatGPT 30.0 / 개발 환경 7.8 / Claude 2.7 / AI 도구 리뷰 1.4 / AI 활용 사례 0.8 인데
// 비중은 활용 사례 20 · 도구 리뷰 16이 최대였다. 구글 기준도 같은 방향이다 — "사이트에 주된 초점이
// 있는가"(Creating helpful content), 리뷰는 직접 써본 증거가 필요하다(Write high quality reviews).
// 이 파이프라인은 경험 창작을 금지하므로 리뷰형 비중이 클수록 불리하다.
const CATEGORY_WEIGHTS: Record<(typeof CATEGORY_OPTIONS)[number], number> = {
  "AI & LLM/Claude · Anthropic": 16,
  "AI & LLM/ChatGPT · OpenAI": 22,
  "AI & LLM/프롬프트 엔지니어링": 7,
  "AI & LLM/AI 도구 리뷰": 9,
  "AI & LLM/AI 활용 사례": 10,
  "개발 & 기술/개발 환경": 14,
  "개발 & 기술/DevOps · 인프라": 5,
  "개발 & 기술/데이터베이스": 4,
  "개발 & 기술/컴퓨터 비전": 4,
  "개발 & 기술/로보틱스": 1,
  "개발 & 기술/기타 언어": 2,
  "IT 트렌드 & 뉴스/기술 뉴스": 3,
  "IT 트렌드 & 뉴스/컨퍼런스 · 행사": 3,
};

const YMYL_PATTERNS = [
  /(?:건강검진|혈압|혈당|콜레스테롤|간수치|증상|질환|의약품|약물|(?<![가-힣])약(?=\s|[을은이의]|$)|복용).*(?:해석|진단|치료|처방|추천)/i,
  /(?:진단|치료|처방).*(?:AI|챗봇|프롬프트)/i,
  /(?:절세|세금\s*(?:계산|상담)|종합부동산세|양도소득세|상속세).*(?:시뮬레이션|추천|방법|상담)/i,
  /(?:법률|소송|계약서).*(?:조언|상담|대응|작성|판단)/i,
  /(?:주식|종목|코인|가상자산|ETF).*(?:추천|선택|매수|매도|투자)/i,
  /(?:주가|코인|가상자산|부동산|환율|시세).*(?:예측|전망)/i,
];

// "후기·사용 리뷰"는 직접 써본 경험을 약속한다("배달앱 리뷰 답글"처럼 리뷰가 소재인 주제는 허용). 이 파이프라인은 AUTHOR_EVIDENCE 없이 경험을 쓰지 않으므로
// 제목이 본문보다 큰 약속을 하게 되고, 구글 리뷰 기준(직접 경험의 증거)도 충족할 수 없다.
const UNSUPPORTED_PROMISE_RE =
  /(?:직접\s*(?:써|해|만들|비교)|실측|측정해봤|넣어봤|사용해봤|테스트해봤|성공한|합격한|후기|(?:사용|솔직|실사용|내돈내산)\s*리뷰|수익\s*\d|\d+%\s*(?:절감|향상|상승))/i;
const CLICKBAIT_RE = /(?:완벽|무조건|최강|충격|미쳤|대박)/i;
const SEARCH_INTENTS = new Set(["troubleshoot", "howto", "compare", "pricing", "explain", "timely"]);

export function opportunityId(opportunity: Pick<TopicOpportunity, "seed" | "type">): string {
  const input = `${opportunity.type}:${normalize(opportunity.seed)}`;
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `opp_${(hash >>> 0).toString(36)}`;
}

export function buildCategoryAllocation(
  requestedCategory: string | null,
  perCategory: number
): Map<string, number> {
  if (requestedCategory) return new Map([[requestedCategory, perCategory]]);
  const total = CATEGORY_OPTIONS.length * perCategory;
  const weightTotal = Object.values(CATEGORY_WEIGHTS).reduce((sum, value) => sum + value, 0);
  const rows = CATEGORY_OPTIONS.map((category, index) => {
    const exact = (total * CATEGORY_WEIGHTS[category]) / weightTotal;
    return { category, index, count: Math.floor(exact), remainder: exact - Math.floor(exact) };
  });
  let remaining = total - rows.reduce((sum, row) => sum + row.count, 0);
  for (const row of [...rows].sort((a, b) => b.remainder - a.remainder || a.index - b.index)) {
    if (remaining-- <= 0) break;
    row.count++;
  }
  return new Map(rows.filter((row) => row.count > 0).map((row) => [row.category, row.count]));
}

const REJECTION_LABELS: Record<string, string> = {
  unknown_category: "카테고리 불일치",
  novel_missing_reason: "novel 근거 누락",
  unknown_opportunity: "미확인 opportunity_id",
  missing_fields: "필수 필드 누락",
  invalid_search_intent: "search_intent 값 오류",
  missing_evidence: "evidence_required 누락",
  invalid_freshness_class: "freshness_class 값 오류",
  expired_or_missing_expiry: "expires_at 누락/만료",
  ymyl_blocked: "YMYL 차단",
  unsupported_promise_or_clickbait: "과장/미검증 표현",
  title_length: "제목 길이 위반(18~55자)",
  duplicate_vs_existing: "기존 글과 중복",
  query_owned: "이미 상위 노출 중인 검색어",
  novel_cap: "novel 비중 초과(20%)",
  dash_cap: "대시(—) 제목 비중 초과(35%)",
  numeric_hook_cap: "숫자 훅 비중 초과(20%)",
  title_form_cap: "제목 형태 편중(40% 초과)",
  entity_cap: "같은 도구·서비스 편중(35% 초과)",
  gsc_cap: "기존 검색 성과 확장형 비중 초과(20%)",
  duplicate_vs_selected: "선택된 항목과 중복",
};

// 제목 형태 — 검색결과 목록에서 같은 골격이 줄줄이 뜨면 기계 티가 나고 클릭률이
// 떨어진다. 실측(최근 60건): 콜론형 60% + 쉼표형 35% = 95%가 두 형태에 몰려 있었다.
// 원인의 절반은 코드였다 — 옛 rewriteDashTitle이 대시 초과분을 전부 콜론으로
// 바꿔 편중을 스스로 만들었다. 지금은 가장 적게 쓴 형태로 돌려보낸다.
const TITLE_FORMS = ["dash", "colon", "comma", "question", "plain"] as const;
type TitleForm = (typeof TITLE_FORMS)[number];

function titleForm(title: string): TitleForm {
  if (/[—–]/.test(title)) return "dash";
  if (title.includes(":")) return "colon";
  if (title.includes(",")) return "comma";
  if (/[?？]\s*$|을까|는가$|나요$/.test(title.trim())) return "question";
  return "plain";
}

// 제목을 구분자 기준 두 토막으로 나눈다. 나뉘지 않으면 형태 변환이 불가능하다.
function splitTitle(title: string): [string, string] | null {
  const match = title.match(/^(.+?)\s*(?:[—–]|:|,)\s*(.+)$/);
  if (!match) return null;
  const [, head, tail] = match;
  return head.trim() && tail.trim() ? [head.trim(), tail.trim()] : null;
}

// 실측 최하위 제목 형태 — 끝을 "정리/총정리/완전정리/가이드/알아보기"로 닫는 제목이다.
// 중위 CTR 2.8%(n=30)로 전 유형 최하위: "NeurIPS 2026 … 정리" 2.8%,
// "ChatGPT 로그인 안 될 때 원인별 해결법 총정리" 3.0%, "ChatGPT API 가격 완전정리" 3.8%.
// 같은 증상형인데 "Claude Code Permission denied 오류 해결법"은 15.0%였다 — 꼬리말이 갈랐다.
// "정보를 모아놨다"는 약속은 공식 페이지·대형 사이트에 밀린다. 프롬프트에서도 금지하지만
// 모델이 습관적으로 붙이므로 여기서 잘라낸다. 의미는 그대로고 약속만 사라진다.
const FILLER_TAIL_RE = /[\s,:·—–-]*(?:완전정리|총정리|정리|가이드|알아보기)\s*$/;

function trimFillerTail(suggestion: TopicSuggestionContract): TopicSuggestionContract {
  const trimmed = suggestion.title.replace(FILLER_TAIL_RE, "").trim();
  if (trimmed === suggestion.title.trim()) return suggestion;
  // 잘라서 너무 짧아지면 원문을 지킨다 — 길이 검증에서 통째로 탈락하는 게 더 나쁘다.
  if (trimmed.length < 18) return suggestion;
  return { ...suggestion, title: trimmed };
}

function toTitleForm(title: string, form: TitleForm): string | null {
  const parts = splitTitle(title);
  if (!parts) return null;
  const [head, tail] = parts;
  if (form === "dash") return `${head} — ${tail}`;
  if (form === "colon") return `${head}: ${tail}`;
  if (form === "comma") return `${head}, ${tail}`;
  // 질문형·평서문형은 뒷토막의 서술을 바꿔야 해서 기계적 변환이 안 된다.
  return null;
}

export function repairTopicSuggestions(input: {
  suggestions: TopicSuggestionContract[];
  opportunities: TopicOpportunity[];
  categoryTargets: Map<string, number>;
  existing: TopicIdentity[];
  /** 우리 글이 이미 10위 안에 있는 검색어 — 같은 검색어의 새 글은 순위를 나눠 먹으므로 버린다. */
  ownedQueries?: OwnedQuery[];
  now?: Date;
}): TopicSuggestionRepairResult {
  const now = input.now ?? new Date();
  const expectedTotal = [...input.categoryTargets.values()].reduce((sum, count) => sum + count, 0);
  const knownIds = new Set(input.opportunities.map(opportunityId));
  // 탈락 원인은 카테고리와 함께 기록한다 — 목표를 채운 카테고리의 탈락은 부족 원인이
  // 아니기 때문이다. (예전에는 전부 합산해 "novel 비중 초과 20건"처럼 부족과 무관한
  // 원인이 메시지를 채웠다.)
  const dropped: { reason: string; category: string }[] = [];
  // 선택 단계 탈락은 후보별로 기록한다 — 1차에서 캡에 걸린 후보가 2차에서 되살아나므로,
  // 끝까지 안 쓰인 후보만 원인으로 남겨야 한다.
  const skipReasons = new Map<number, { reason: string; category: string }>();
  const countDropped = (reason: string, category: string) => dropped.push({ reason, category });

  const valid = input.suggestions
    // 꼬리말("…총정리")은 검증 전에 떼어낸다 — 떼고 나서 길이·중복을 판정해야 한다.
    .map((suggestion, index) => ({ suggestion: trimFillerTail(suggestion), index }))
    .filter(({ suggestion }) => {
      const reason = validateSuggestion(suggestion, knownIds, input.categoryTargets, now);
      if (reason) countDropped(reason, suggestion.category);
      return !reason;
    })
    .filter(({ suggestion }) => {
      const duplicate = isHardDuplicate(suggestion, input.existing);
      if (duplicate) countDropped("duplicate_vs_existing", suggestion.category);
      return !duplicate;
    })
    .filter(({ suggestion }) => {
      const owned = findOwnedQuery(suggestion, input.ownedQueries ?? []);
      if (owned) countDropped("query_owned", suggestion.category);
      return !owned;
    })
    .sort((a, b) => titlePreference(a.suggestion.title) - titlePreference(b.suggestion.title) || a.index - b.index);

  const maxNovel = Math.floor(expectedTotal * 0.2);
  // 기존 글의 GSC 검색어에서 온 후보는 배치의 20%까지만. 과거 성과만 좇으면 옛 글 하나가
  // 인접 주제로 끝없이 증식한다(2026-09 DeepFaceLab 사례). 외부 트렌드와 겹치는 후보는 예외 —
  // 지금도 화제라는 증거가 있으면 과거 노출은 오히려 가산점이다.
  const maxGscOnly = Math.max(1, Math.floor(expectedTotal * 0.2));
  const opportunityById = new Map(input.opportunities.map((item) => [opportunityId(item), item]));
  let gscOnlyCount = 0;
  const maxDash = Math.floor(expectedTotal * 0.35);
  const maxNumericHook = Math.floor(expectedTotal * 0.2);
  // 한 형태가 배치의 40%를 넘지 못하게 한다 (배치가 작으면 최소 2개는 허용).
  const maxPerForm = Math.max(2, Math.ceil(expectedTotal * 0.4));
  // 같은 도구·서비스(entity)가 배치의 35%를 넘지 못하게 한다.
  // 한 주제에 몰리면 서로 검색결과를 잡아먹고, 그 주제가 무너질 때 유입 전체가 흔들린다.
  // 실측: 스파이크 글 1편이 8주 클릭의 40%를 차지해 그 글 하락이 전체 하락처럼 보였다.
  // 프롬프트는 30% 이하를 요구하고 코드는 35%에서 자른다 — 살짝 넘는 건 허용하되 폭주는 막는다.
  // 단일 카테고리 요청("Claude · Anthropic만 5개")은 애초에 한 entity가 정상이라 적용하지 않는다.
  const maxPerEntity =
    input.categoryTargets.size > 1 ? Math.max(2, Math.ceil(expectedTotal * 0.35)) : Infinity;
  const selected: TopicSuggestionContract[] = [];
  const usedIndices = new Set<number>();
  const numericCounts = new Map<string, number>();
  const formCounts = new Map<TitleForm, number>();
  const entityCounts = new Map<string, number>();
  let novelCount = 0;
  let dashCount = 0;

  // 1차: 다양성 캡(novel/대시/숫자훅/제목형태)을 지키며 채운다.
  for (const [category, target] of input.categoryTargets) {
    const candidates = valid.filter(({ suggestion }) => suggestion.category === category);
    for (const { suggestion: original, index } of candidates) {
      // 목표를 채우면 남은 후보는 "여유분"이다 — 부족 원인이 아니므로 세지 않는다.
      if (selected.filter((item) => item.category === category).length >= target) break;
      const novel = original.opportunityId === "novel";
      if (novel && novelCount >= maxNovel) {
        skipReasons.set(index, { reason: "novel_cap", category });
        continue;
      }
      const gscOnly = isGscOnlyOpportunity(opportunityById.get(original.opportunityId));
      if (gscOnly && gscOnlyCount >= maxGscOnly) {
        skipReasons.set(index, { reason: "gsc_cap", category });
        continue;
      }

      // 형태 캡을 넘으면 버리지 않고 **가장 적게 쓴 형태**로 재작성해 후보를 살린다.
      // 대시 캡도 같은 경로로 처리한다 — 이전처럼 콜론으로만 몰아주지 않는다.
      let suggestion = original;
      let form = titleForm(suggestion.title);
      const overCap = (candidate: TitleForm) =>
        (formCounts.get(candidate) ?? 0) >= maxPerForm ||
        (candidate === "dash" && dashCount >= maxDash);
      if (overCap(form)) {
        const leastUsed = TITLE_FORMS
          .filter((candidate) => !overCap(candidate))
          .sort((a, b) => (formCounts.get(a) ?? 0) - (formCounts.get(b) ?? 0));
        for (const candidate of leastUsed) {
          const rewritten = toTitleForm(suggestion.title, candidate);
          if (rewritten && rewritten.length >= 18 && rewritten.length <= 55) {
            suggestion = { ...suggestion, title: rewritten };
            form = candidate;
            break;
          }
        }
      }

      const numericHook = extractNumericHook(suggestion.title);
      if (form === "dash" && dashCount >= maxDash) {
        skipReasons.set(index, { reason: "dash_cap", category });
        continue;
      }
      if ((formCounts.get(form) ?? 0) >= maxPerForm) {
        skipReasons.set(index, { reason: "title_form_cap", category });
        continue;
      }
      if (numericHook && (numericCounts.get(numericHook) ?? 0) >= maxNumericHook) {
        skipReasons.set(index, { reason: "numeric_hook_cap", category });
        continue;
      }
      const identity = semanticTopicIdentity(suggestion);
      if (identity.entity && (entityCounts.get(identity.entity) ?? 0) >= maxPerEntity) {
        skipReasons.set(index, { reason: "entity_cap", category });
        continue;
      }
      if (isHardDuplicate(suggestion, [...input.existing, ...selected])) {
        skipReasons.set(index, { reason: "duplicate_vs_selected", category });
        continue;
      }

      const similarity = strongestSimilarity(suggestion, input.existing);
      selected.push({
        ...suggestion,
        semanticIdentity: identity.key,
        cannibalizationWarning: similarity?.warning ?? null,
      });
      usedIndices.add(index);
      if (novel) novelCount++;
      if (gscOnly) gscOnlyCount++;
      if (form === "dash") dashCount++;
      formCounts.set(form, (formCounts.get(form) ?? 0) + 1);
      if (identity.entity) entityCounts.set(identity.entity, (entityCounts.get(identity.entity) ?? 0) + 1);
      if (numericHook) numericCounts.set(numericHook, (numericCounts.get(numericHook) ?? 0) + 1);
    }
  }

  // 2차: 다양성 캡 때문에 카테고리 목표를 못 채운 경우, 안전·중복 검증은 유지한 채
  // 캡을 넘겨서라도 나머지 안전한 후보로 목표를 채운다. 캡은 "선호"일 뿐 발행 자체를
  // 막을 만한 필수 조건이 아니므로, 후보 데이터가 부족한 니치 카테고리에서 전체 배치가
  // 통째로 실패하는 것을 막는다.
  for (const [category, target] of input.categoryTargets) {
    // 캡을 넘겨 채울 때도 GSC 확장형은 맨 뒤로 — 제목 형태 캡 등으로 밀린 트렌드 후보가
    // 남아 있는데 과거 검색어 후보가 빈자리를 먼저 차지하면 gsc_cap이 무력해진다.
    const candidates = valid
      .filter(({ suggestion }) => suggestion.category === category)
      .sort(
        (a, b) =>
          Number(isGscOnlyOpportunity(opportunityById.get(a.suggestion.opportunityId))) -
          Number(isGscOnlyOpportunity(opportunityById.get(b.suggestion.opportunityId)))
      );
    for (const { suggestion: original, index } of candidates) {
      if (selected.filter((item) => item.category === category).length >= target) break;
      if (usedIndices.has(index)) continue;

      // 캡을 넘겨서라도 채우는 단계지만, 형태만은 가장 적게 쓴 쪽으로 돌려
      // 목록의 골격 편중을 줄인다.
      let suggestion = original;
      const leastUsed = [...TITLE_FORMS].sort(
        (a, b) => (formCounts.get(a) ?? 0) - (formCounts.get(b) ?? 0)
      )[0];
      if (titleForm(suggestion.title) !== leastUsed) {
        const rewritten = toTitleForm(suggestion.title, leastUsed);
        if (rewritten && rewritten.length >= 18 && rewritten.length <= 55) {
          suggestion = { ...suggestion, title: rewritten };
        }
      }
      // 중복으로 버릴 후보가 형태 집계를 부풀리지 않도록 채택 후에 센다.
      if (isHardDuplicate(suggestion, [...input.existing, ...selected])) {
        skipReasons.set(index, { reason: "duplicate_vs_selected", category });
        continue;
      }
      formCounts.set(titleForm(suggestion.title), (formCounts.get(titleForm(suggestion.title)) ?? 0) + 1);

      const similarity = strongestSimilarity(suggestion, input.existing);
      selected.push({
        ...suggestion,
        semanticIdentity: semanticTopicIdentity(suggestion).key,
        cannibalizationWarning: similarity?.warning ?? null,
      });
      usedIndices.add(index);
      skipReasons.delete(index);
    }
  }

  // 부족분 회계 — 어느 카테고리가 몇 개 모자랐고 후보는 몇 개였는지 그대로 보고한다.
  const shortfallByCategory: TopicSuggestionCategoryShortfall[] = [];
  for (const [category, target] of input.categoryTargets) {
    const count = selected.filter((item) => item.category === category).length;
    if (count >= target) continue;
    shortfallByCategory.push({
      category,
      target,
      selected: count,
      candidates: valid.filter(({ suggestion }) => suggestion.category === category).length,
    });
  }
  const shortfall = expectedTotal - selected.length;

  // 부족한 카테고리에서, 끝까지 안 쓰인 후보의 탈락 원인만 합산한다. 목표를 채운
  // 카테고리의 탈락은 "여유분"이므로 원인에 넣으면 오해를 만든다.
  const shortCategories = new Set(shortfallByCategory.map((row) => row.category));
  const rejectionCounts = new Map<string, number>();
  for (const entry of [...dropped, ...skipReasons.values()]) {
    // 목표에 없는 카테고리로 온 후보는 어느 카테고리를 비웠는지 알 수 없으니,
    // 부족이 있을 때는 원인으로 함께 보고한다.
    const relevant = shortCategories.has(entry.category)
      || (shortfall > 0 && !input.categoryTargets.has(entry.category));
    if (!relevant) continue;
    rejectionCounts.set(entry.reason, (rejectionCounts.get(entry.reason) ?? 0) + 1);
  }
  const rejectionBreakdown = [...rejectionCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => `${REJECTION_LABELS[reason] ?? reason} ${count}건`)
    .join(", ");

  // 부분 성공은 받는다 — 통과한 후보와 생성 비용을 같이 버리는 것이 더 나쁘다.
  // 다만 절반 넘게 비면 데이터·프롬프트 쪽 문제이므로 원인과 함께 실패시킨다.
  if (selected.length < Math.ceil(expectedTotal * MIN_FILL_RATIO)) {
    const categories = shortfallByCategory
      .map((row) => `${row.category} ${row.selected}/${row.target}(후보 ${row.candidates})`)
      .join(", ");
    throw new Error(
      `추천 계약 불충족: ${expectedTotal}개 필요, 안전·중복·다양성 검증 후 ${selected.length}개` +
        (rejectionBreakdown ? ` [탈락 원인: ${rejectionBreakdown}]` : "") +
        (categories ? ` [부족 카테고리: ${categories}]` : "")
    );
  }
  return {
    items: selected,
    rejected: input.suggestions.length - selected.length,
    duplicates: [...dropped, ...skipReasons.values()].filter((entry) =>
      entry.reason === "duplicate_vs_existing" || entry.reason === "duplicate_vs_selected"
    ).length,
    shortfall,
    shortfallByCategory,
    rejectionBreakdown,
  };
}

const GSC_SIGNALS = new Set(["gsc", "gsc:query-page"]);
const EXTERNAL_TREND_SIGNALS = new Set(["news", "google", "naver", "hackernews", "geeknews", "official"]);

function isGscOnlyOpportunity(opportunity: TopicOpportunity | undefined): boolean {
  if (!opportunity) return false;
  const fromGsc = opportunity.type === "gsc_expand" || opportunity.signals.some((signal) => GSC_SIGNALS.has(signal));
  return fromGsc && !opportunity.signals.some((signal) => EXTERNAL_TREND_SIGNALS.has(signal));
}

export function isTopicExpired(expiresAt: string | null | undefined, now = new Date()): boolean {
  if (!expiresAt) return false;
  const timestamp = Date.parse(expiresAt);
  return Number.isFinite(timestamp) && timestamp <= now.getTime();
}

export function topicFreshnessPenalty(
  expiresAt: string | null | undefined,
  nowMs = Date.now()
): number {
  if (!expiresAt) return 0;
  const expiresMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresMs)) return 0;
  const daysRemaining = (expiresMs - nowMs) / 86_400_000;
  if (daysRemaining <= 0) return -1000;
  if (daysRemaining <= 2) return -20;
  if (daysRemaining <= 7) return -10;
  return 0;
}

export function isYmyTopic(value: string): boolean {
  return YMYL_PATTERNS.some((pattern) => pattern.test(value));
}

function validateSuggestion(
  suggestion: TopicSuggestionContract,
  knownIds: Set<string>,
  categoryTargets: Map<string, number>,
  now: Date
): string | null {
  if (!categoryTargets.has(suggestion.category)) return "unknown_category";
  if (suggestion.opportunityId === "novel") {
    if (!suggestion.novelReason?.trim()) return "novel_missing_reason";
  } else if (!knownIds.has(suggestion.opportunityId)) {
    return "unknown_opportunity";
  }
  if (!suggestion.readerProblem.trim() || !suggestion.searchIntent.trim() || !suggestion.whyNow.trim()) {
    return "missing_fields";
  }
  if (!SEARCH_INTENTS.has(suggestion.searchIntent)) return "invalid_search_intent";
  if (!suggestion.evidenceRequired.trim()) return "missing_evidence";
  if (!(FRESHNESS_CLASSES as readonly string[]).includes(suggestion.freshnessClass)) return "invalid_freshness_class";
  if (suggestion.freshnessClass !== "evergreen") {
    if (!suggestion.expiresAt || isTopicExpired(suggestion.expiresAt, now)) return "expired_or_missing_expiry";
  }
  const combined = `${suggestion.title} ${suggestion.keyword ?? ""} ${suggestion.readerProblem}`;
  if (isYmyTopic(combined)) return "ymyl_blocked";
  if (UNSUPPORTED_PROMISE_RE.test(suggestion.title) || CLICKBAIT_RE.test(suggestion.title)) {
    return "unsupported_promise_or_clickbait";
  }
  if (suggestion.title.trim().length < 18 || suggestion.title.trim().length > 55) return "title_length";
  return null;
}

function titlePreference(title: string): number {
  let penalty = title.length >= 26 && title.length <= 42 ? 0 : 4;
  if (titleForm(title) === "dash") penalty += 2;
  if (extractNumericHook(title)) penalty += 1;
  return penalty;
}

function extractNumericHook(title: string): string | null {
  const match = title.match(/\b\d+(?:분|가지|개|단계|선|년|%)?/);
  return match?.[0].toLowerCase() ?? null;
}

function isHardDuplicate(candidate: TopicIdentity, existing: TopicIdentity[]): boolean {
  return existing.some((item) => analyzeTopicSimilarity(candidate, item).duplicate);
}

function strongestSimilarity(candidate: TopicIdentity, existing: TopicIdentity[]) {
  return existing
    .map((item) => analyzeTopicSimilarity(candidate, item))
    .filter((result) => result.warning)
    .sort((a, b) => b.score - a.score)[0];
}

function normalize(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^0-9a-z가-힣]+/g, "");
}
