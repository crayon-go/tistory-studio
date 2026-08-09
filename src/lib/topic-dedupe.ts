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
