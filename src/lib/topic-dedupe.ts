export interface TopicIdentity {
  title: string;
  keyword?: string | null;
}

export interface SemanticTopicIdentity {
  entity: string;
  intent: string;
  taskTokens: string[];
  key: string;
}

export interface TopicSimilarity {
  duplicate: boolean;
  warning: string | null;
  score: number;
}

export function filterNewTopicSuggestions<T extends TopicIdentity>(
  suggestions: T[],
  existing: TopicIdentity[]
): { items: T[]; skipped: number } {
  const seen = new Set<string>();
  for (const item of existing) {
    for (const key of topicIdentityKeys(item)) seen.add(key);
  }

  const items: T[] = [];
  let skipped = 0;
  for (const item of suggestions) {
    const keys = topicIdentityKeys(item);
    if (
      keys.some((key) => seen.has(key)) ||
      [...existing, ...items].some((other) => analyzeTopicSimilarity(item, other).duplicate)
    ) {
      skipped++;
      continue;
    }
    items.push(item);
    for (const key of keys) seen.add(key);
  }

  return { items, skipped };
}

export function semanticTopicIdentity(item: TopicIdentity): SemanticTopicIdentity {
  const text = `${item.keyword ?? ""} ${item.title}`.normalize("NFKC").toLowerCase();
  const entity = extractEntity(text);
  const intent = extractIntent(text);
  const taskTokens = tokenize(text).filter(
    (token) => !STOP_WORDS.has(token) && !tokenize(entity).includes(token)
  );
  return {
    entity,
    intent,
    taskTokens,
    key: `${normalizeIdentityPart(entity)}:${intent}:${[...new Set(taskTokens)].sort().join("-")}`,
  };
}

export function analyzeTopicSimilarity(a: TopicIdentity, b: TopicIdentity): TopicSimilarity {
  const exactA = topicIdentityKeys(a);
  const exactB = new Set(topicIdentityKeys(b));
  if (exactA.some((key) => exactB.has(key))) {
    return { duplicate: true, warning: "동일 제목 또는 검색어", score: 1 };
  }
  const left = semanticTopicIdentity(a);
  const right = semanticTopicIdentity(b);
  if (!left.entity || left.entity !== right.entity) return { duplicate: false, warning: null, score: 0 };
  const overlap = tokenOverlap(left.taskTokens, right.taskTokens);
  const duplicate = left.intent === right.intent && overlap >= 0.6;
  const warning = !duplicate && left.intent === right.intent
    ? `${right.entity} ${right.intent} 검색 의도가 기존 주제와 겹칠 수 있음`
    : null;
  return { duplicate, warning, score: left.intent === right.intent ? 0.5 + overlap / 2 : overlap / 4 };
}

// 이미 우리 글이 검색 상위에 있는 검색어. 같은 검색어로 새 글을 쓰면 순위를 나눠 먹는다
// (2026-10 실측: "제 쪽 오류로 인해 이미지를 생성하지 못했습니다" — /488 1.6위인데 같은 주제
// /628이 생겨 5위로 노출을 나눴다). 제목 비교만으로는 못 잡는다 — 에러 문구 표기가 조금씩
// 다르고 한쪽 제목엔 서비스명이 없다. 검색어 자체가 겹치는지를 본다.
export interface OwnedQuery {
  query: string;
  page: string;
  position: number;
  impressions: number;
}

const OWNED_MAX_POSITION = 10;
const OWNED_MIN_IMPRESSIONS = 30;
// 의도 중립어를 뗀 핵심끼리의 글자쌍 유사도. 0.85면 표기·조사 차이("claude: command not found" ↔
// "claude command not found")는 같게, "claude code" ↔ "claude code 한글 깨짐"(0.80)은 다르게 본다.
const OWNED_MIN_SIMILARITY = 0.85;
// 유사도만 보면 짧은 이름 + 두 글자 꼬리가 다 같은 검색어가 된다("chatgpt 요금제 환불" 0.90,
// "claude update 안됨" 0.92). 한쪽에만 있는 단어가 의도를 바꾸는 말이면 다른 검색어다.
// 아래 단어는 의도를 바꾸지 않는다 — "chatgpt 요금제 비교 2026"은 "chatgpt 요금제"와 같은 수요다.
const INTENT_NEUTRAL_WORDS = new Set([
  "비교", "차이", "정리", "총정리", "방법", "사용법", "하는법", "가이드", "추천", "최신",
  "뜻", "의미", "설명", "알아보기", "2025", "2026", "2027",
]);

/** GSC 검색어×페이지 행에서 우리 글이 10위 안에 있는 검색어만 남긴다 (검색어별 최고 순위 페이지). */
export function ownedQueriesFromGsc(
  rows: { query: string; page: string; impressions: number; position: number }[]
): OwnedQuery[] {
  const best = new Map<string, OwnedQuery>();
  for (const row of rows) {
    // 섹션 바로가기(#앵커)·모바일 주소(/m/123) 노출은 본문 페이지와 같은 글이다.
    const page = row.page.split("#")[0].replace(/\/m\/(\d+)$/, "/$1");
    if (!row.query.trim() || row.position > OWNED_MAX_POSITION || row.impressions < OWNED_MIN_IMPRESSIONS) continue;
    const key = compactText(row.query);
    const prev = best.get(key);
    if (!prev || row.position < prev.position) {
      best.set(key, { query: row.query, page, position: row.position, impressions: row.impressions });
    }
  }
  return [...best.values()].sort((a, b) => b.impressions - a.impressions);
}

/** 후보의 검색어(또는 제목 앞토막)가 이미 우리 글이 잡고 있는 검색어와 사실상 같으면 그 검색어를 돌려준다. */
export function findOwnedQuery(candidate: TopicIdentity, owned: OwnedQuery[]): OwnedQuery | null {
  const probes = [candidate.keyword ?? "", candidate.title.split(/\s*(?:[—–:,|]|\s-\s)\s*/)[0]]
    .map((raw) => ({ raw, compact: compactText(raw), core: coreText(raw) }))
    .filter((probe) => probe.compact.length >= 4);
  if (probes.length === 0) return null;
  let match: { item: OwnedQuery; score: number } | null = null;
  for (const item of owned) {
    const query = compactText(item.query);
    const queryCore = coreText(item.query);
    for (const probe of probes) {
      // 의도 중립어를 뗀 핵심끼리 비교한다 — "chatgpt 요금제 비교 2026"도 "chatgpt 요금제"와 같은 수요다.
      const score = bigramDice(probe.core, queryCore);
      if (score < OWNED_MIN_SIMILARITY || (match && score <= match.score)) continue;
      if (hasIntentChangingWord(probe.raw, query) || hasIntentChangingWord(item.query, probe.compact)) continue;
      match = { item, score };
    }
  }
  return match?.item ?? null;
}

// text의 단어 중 other(붙여 쓴 형태)에 없고 의도 중립어도 아닌 단어가 있는가.
// 붙여 쓴 형태와 비교해야 "챗 지피티"와 "챗지피티" 같은 띄어쓰기 차이를 다른 단어로 보지 않는다.
function hasIntentChangingWord(text: string, otherCompact: string): boolean {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 2)
    .some((word) => !otherCompact.includes(word) && !INTENT_NEUTRAL_WORDS.has(word));
}

function coreText(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word && !INTENT_NEUTRAL_WORDS.has(word))
    .join("");
}

function compactText(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function bigramDice(a: string, b: string): number {
  if (a === b) return 1;
  const grams = (value: string) => {
    const set = new Set<string>();
    for (let i = 0; i < value.length - 1; i++) set.add(value.slice(i, i + 2));
    return set;
  };
  const left = grams(a);
  const right = grams(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared++;
  return (2 * shared) / (left.size + right.size);
}

const STOP_WORDS = new Set([
  "사용법", "방법", "하는", "해결", "정리", "가이드", "비교", "차이", "추천", "오류",
  "에러", "안됨", "가격", "비용", "무료", "유료", "최신", "처음", "초보", "위한",
  "가지", "단계", "2026", "때", "법",
]);

function extractEntity(text: string): string {
  const known = text.match(
    /(claude code|claude artifacts|claude|chatgpt|openai|gemini|perplexity|cursor|copilot|windsurf|notebooklm|ollama|lm studio|cloudflare|vs code|vscode|docker|github actions|next\.js|react|typescript|node\.js|npm|rag|mcp|chroma|deepfacelab|deepfacelive|sora|runway|파이썬|로봇청소기)/i
  );
  if (known) return known[1].replace(/^vscode$/i, "vs code");
  return tokenize(text).filter((token) => !STOP_WORDS.has(token)).slice(0, 2).join(" ");
}

function extractIntent(text: string): string {
  if (/(vs|비교|차이|대안|추천)/i.test(text)) return "compare";
  if (/(가격|비용|요금|무료|유료|구독)/i.test(text)) return "pricing";
  if (/(오류|에러|안됨|안 될|느릴|해결|permission|not found|먹통)/i.test(text)) return "troubleshoot";
  if (/(설치|세팅|설정)/i.test(text)) return "setup";
  if (/(사용법|하는 법|만들기|자동화)/i.test(text)) return "howto";
  if (/(출시|업데이트|발표|일정|뉴스)/i.test(text)) return "timely";
  return "explain";
}

function tokenize(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^0-9a-z가-힣\s]/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 2);
}

function tokenOverlap(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const left = new Set(a);
  const right = new Set(b);
  let shared = 0;
  for (const token of left) if (right.has(token)) shared++;
  return shared / Math.min(left.size, right.size);
}

function topicIdentityKeys(item: TopicIdentity): string[] {
  const keys: string[] = [];
  const title = normalizeIdentityPart(item.title);
  if (title) keys.push(`title:${title}`);

  const keyword = normalizeIdentityPart(item.keyword ?? "");
  if (keyword.length >= 4) keys.push(`keyword:${keyword}`);

  return keys;
}

function normalizeIdentityPart(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .trim();
}
