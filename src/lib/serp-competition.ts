import { getCached, setCached } from "./gsc";

export interface SerpResult {
  title: string;
  link: string;
  description?: string;
}

const SERP_CACHE_HOURS = 48;

export interface SerpCompetition {
  keyword: string;
  score: number; // 높을수록 공략 쉬움
  difficulty: "easy" | "medium" | "hard";
  reason: string;
  results: SerpResult[];
}

const AUTHORITY_RE =
  /(docs\.|developer\.|platform\.|support\.|help\.|code\.claude\.com|platform\.claude\.com|support\.claude\.com|docs\.anthropic\.com|cloudflare\.com|openai\.com|anthropic\.com|google\.|microsoft\.com|github\.com|mozilla\.org|wikipedia\.org|namu\.wiki|zdnet|itworld|cio|chosun|joins|donga|hani|khan|mk\.co\.kr|yna\.co\.kr|news\.|techcrunch|theverge)/i;
const UGC_RE = /(tistory\.com|velog\.io|brunch\.co\.kr|blog\.naver\.com|post\.naver\.com|medium\.com|reddit\.com|clien\.net|dcinside\.com|fmkorea|stackoverflow\.com|okky\.kr)/i;

export function estimateSerpCompetition(keyword: string, results: SerpResult[]): SerpCompetition {
  const normalizedKeyword = normalize(keyword);
  let authorityCount = 0;
  let ugcCount = 0;
  let exactTitleCount = 0;
  let staleCount = 0;

  for (const result of results) {
    const haystack = `${stripHtml(result.title)} ${result.link}`;
    if (AUTHORITY_RE.test(haystack)) authorityCount++;
    if (UGC_RE.test(haystack)) ugcCount++;
    const normalizedTitle = normalize(stripHtml(result.title));
    if (normalizedKeyword && normalizedTitle.includes(normalizedKeyword)) exactTitleCount++;
    if (/(202[0-4]|201\d)/.test(result.title + " " + (result.description ?? ""))) staleCount++;
  }

  let score = 55;
  score -= authorityCount * 9;
  score -= exactTitleCount * 7;
  score += ugcCount * 8;
  score += staleCount * 4;
  if (results.length < 5) score += 8;
  score = Math.max(0, Math.min(100, score));

  const difficulty = score >= 68 ? "easy" : score >= 42 ? "medium" : "hard";
  const reason = [
    `대형/공식 ${authorityCount}개`,
    `블로그/커뮤니티 ${ugcCount}개`,
    `정확 제목 ${exactTitleCount}개`,
    staleCount > 0 ? `오래된 결과 ${staleCount}개` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return { keyword, score, difficulty, reason, results };
}

export async function fetchNaverSerpCompetition(
  keywords: string[],
  opts?: { display?: number; limit?: number; force?: boolean; cacheHours?: number }
): Promise<{ items: SerpCompetition[]; errors: { keyword: string; message: string }[] }> {
  const id = process.env.NAVER_CLIENT_ID;
  const secret = process.env.NAVER_CLIENT_SECRET;
  if (!id || !secret) {
    return { items: [], errors: keywords.map((keyword) => ({ keyword, message: "NAVER_CLIENT_ID/SECRET 환경변수 없음" })) };
  }

  const selected = keywords.slice(0, opts?.limit ?? 8);
  const items: SerpCompetition[] = [];
  const errors: { keyword: string; message: string }[] = [];
  for (const keyword of selected) {
    const cacheKey = serpCacheKey(keyword, opts?.display ?? 10);
    if (!opts?.force) {
      const cached = getCached<SerpCompetition>(cacheKey, opts?.cacheHours ?? SERP_CACHE_HOURS);
      if (cached) {
        items.push(cached);
        continue;
      }
    }
    try {
      const url = new URL("https://openapi.naver.com/v1/search/webkr.json");
      url.searchParams.set("query", keyword);
      url.searchParams.set("display", String(opts?.display ?? 10));
      url.searchParams.set("sort", "sim");
      const res = await fetch(url, {
        headers: {
          "X-Naver-Client-Id": id,
          "X-Naver-Client-Secret": secret,
        },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
      const data = (await res.json()) as { items?: { title: string; link: string; description?: string }[] };
      const item = estimateSerpCompetition(keyword, data.items ?? []);
      setCached(cacheKey, item);
      items.push(item);
    } catch (err) {
      errors.push({ keyword, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return { items, errors };
}

export function serpCacheKey(keyword: string, display: number): string {
  return `serp:naver:${display}:${keyword.trim().toLowerCase()}`;
}

function normalize(value: string): string {
  return stripHtml(value)
    .toLowerCase()
    .replace(/[^0-9a-z가-힣]/g, "")
    .trim();
}

function stripHtml(value: string): string {
  return value.replace(/<[^>]*>/g, "").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}
