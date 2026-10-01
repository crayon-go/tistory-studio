// 외부 트렌드 데이터 통합 fetcher.
// 각 소스는 실패해도 전체가 죽지 않도록 독립 처리.

import { db } from "./db";
import { userAgentTag } from "./brand";

const FETCH_TIMEOUT = 10_000;
const NAVER_DATALAB_BATCH_SIZE = 5;

export interface TrendItem {
  source: "news" | "google" | "naver" | "hackernews" | "geeknews" | "official";
  text: string; // 검색어/제목/요약 등 LLM이 읽을 텍스트
  meta?: string; // 부가 정보 (점수, 시간 등)
  url?: string;
}

export interface TrendsBundle {
  fetchedAt: string;
  items: TrendItem[];
  errors: { source: string; message: string }[];
}

export interface NaverKeywordGroup {
  groupName: string;
  keywords: string[];
}

export const NAVER_KEYWORD_GROUPS: NaverKeywordGroup[] = [
  { groupName: "AI 챗봇", keywords: ["ChatGPT", "Claude", "Gemini", "Perplexity"] },
  { groupName: "AI 코딩 도구", keywords: ["Cursor", "Claude Code", "GitHub Copilot", "Windsurf"] },
  { groupName: "AI 활용", keywords: ["프롬프트 엔지니어링", "바이브 코딩", "AI 자동화", "AI 이미지 생성"] },
  { groupName: "OpenAI", keywords: ["OpenAI", "ChatGPT API", "GPT-5", "Sora"] },
  { groupName: "Anthropic", keywords: ["Anthropic", "Claude Code", "Claude API", "Claude Artifacts"] },
  { groupName: "Google AI", keywords: ["Gemini", "NotebookLM", "Google AI Studio", "Veo"] },
  { groupName: "로컬 AI", keywords: ["Ollama", "LM Studio", "llama.cpp", "로컬 LLM"] },
  { groupName: "RAG", keywords: ["RAG", "벡터 데이터베이스", "Chroma", "임베딩"] },
  { groupName: "AI 에이전트", keywords: ["AI 에이전트", "MCP", "Computer Use", "브라우저 자동화"] },
  { groupName: "이미지 AI", keywords: ["Midjourney", "Stable Diffusion", "이미지 생성 AI", "배경 제거 AI"] },
  { groupName: "영상 AI", keywords: ["Sora", "Runway", "Veo", "AI 영상 생성"] },
  { groupName: "음성 AI", keywords: ["ElevenLabs", "Whisper", "TTS", "음성 인식"] },
  { groupName: "개발 환경", keywords: ["VS Code", "WSL", "Node.js", "npm"] },
  { groupName: "DevOps", keywords: ["Docker", "Cloudflare Tunnel", "GitHub Actions", "Kubernetes"] },
  { groupName: "데이터베이스", keywords: ["PostgreSQL", "SQLite", "Redis", "벡터DB"] },
  { groupName: "프론트엔드", keywords: ["Next.js", "React", "TypeScript", "Tailwind"] },
  { groupName: "백엔드", keywords: ["FastAPI", "Node.js", "Go 언어", "Spring Boot"] },
  { groupName: "개발 오류", keywords: ["command not found", "permission denied", "npm 오류", "VS Code 안됨"] },
  { groupName: "AI 가격", keywords: ["ChatGPT 가격", "Claude 가격", "API 가격", "AI 요금제"] },
  { groupName: "AI 비교", keywords: ["ChatGPT vs Claude", "Claude vs Gemini", "Cursor vs Copilot", "AI 도구 비교"] },
  { groupName: "생산성 자동화", keywords: ["n8n", "Zapier", "Make", "업무 자동화"] },
  { groupName: "문서 자동화", keywords: ["Notion AI", "NotebookLM", "PDF 요약", "회의록 요약"] },
  { groupName: "검색 AI", keywords: ["Perplexity", "AI 검색", "구글 AI Overview", "SearchGPT"] },
  { groupName: "보안/프라이버시", keywords: ["AI 개인정보", "Claude 보안", "ChatGPT 학습", "데이터 보관"] },
  { groupName: "모바일 AI", keywords: ["갤럭시 AI", "애플 인텔리전스", "모바일 AI", "온디바이스 AI"] },
  { groupName: "업무용 AI", keywords: ["Microsoft Copilot", "Google Workspace AI", "Excel AI", "PPT AI"] },
  { groupName: "오픈소스 AI", keywords: ["Llama", "Mistral", "Qwen", "Hugging Face"] },
  { groupName: "개발 언어", keywords: ["Python", "Go", "Rust", "Zig"] },
  { groupName: "홈서버", keywords: ["홈서버", "NAS", "Proxmox", "라즈베리파이"] },
  { groupName: "블로그 수익화", keywords: ["애드센스", "티스토리", "블로그 자동화", "SEO"] },
];

export interface OfficialTrendFeed {
  name: string;
  url: string;
}

export const OFFICIAL_TREND_FEEDS: OfficialTrendFeed[] = [
  { name: "OpenAI", url: "https://openai.com/news/rss.xml" },
  { name: "Anthropic", url: "https://www.anthropic.com/news/rss.xml" },
  { name: "Google AI", url: "https://blog.google/technology/ai/rss/" },
  { name: "Cloudflare", url: "https://blog.cloudflare.com/rss/" },
  { name: "GitHub", url: "https://github.blog/feed/" },
  { name: "Hugging Face", url: "https://huggingface.co/blog/feed.xml" },
];

// Google 뉴스 한국판 검색 RSS — 국내 언론이 지금 다루는 AI 화제.
// 2026-09-25 추가: 기존 소스만으로는 주제 후보 상위 40개가 전부 우리 GSC 검색어였다.
// Google 트렌드 KR 일일 검색어는 연예·명절 위주라 전부 걸러지고, 네이버 데이터랩은 미리
// 등록한 키워드의 상대 추이라 "새로 뜨는 것"을 못 찾는다. 뉴스 헤드라인이 비개발자가
// 실제로 접하는 화제(신모델 공개, 무료로 풀린 기능, 정책 변화)를 가장 직접 보여준다.
export const GOOGLE_NEWS_QUERIES = [
  "챗GPT OR 제미나이 OR 클로드 when:3d",
  "생성형 AI 출시 OR 공개 when:3d",
  "AI 무료 기능 when:7d",
  "AI 앱 OR AI 서비스 when:3d",
];

const CACHE_KEY = "trends:bundle";

// 1시간 캐싱. 새로고침 클릭 시에만 갱신되므로 굳이 짧을 필요 없음.
export async function getTrends(force: boolean): Promise<TrendsBundle> {
  if (!force) {
    const row = db()
      .prepare(
        "SELECT payload, fetched_at FROM gsc_daily_cache WHERE cache_key = ? AND fetched_at > datetime('now', '-1 hours')"
      )
      .get(CACHE_KEY) as { payload: string } | undefined;
    if (row) return JSON.parse(row.payload) as TrendsBundle;
  }

  const errors: TrendsBundle["errors"] = [];
  const all: TrendItem[] = [];

  const results = await Promise.allSettled([
    fetchGoogleNews(),
    fetchGoogleTrends(),
    fetchNaverDataLab(),
    fetchHackerNews(),
    fetchGeekNews(),
    fetchOfficialFeeds(),
  ]);

  const sources = ["news", "google", "naver", "hackernews", "geeknews", "official"] as const;
  results.forEach((r, i) => {
    if (r.status === "fulfilled") {
      all.push(...r.value);
    } else {
      errors.push({
        source: sources[i],
        message: r.reason instanceof Error ? r.reason.message : String(r.reason),
      });
    }
  });

  const bundle: TrendsBundle = {
    fetchedAt: new Date().toISOString(),
    items: all,
    errors,
  };

  db()
    .prepare(
      `INSERT INTO gsc_daily_cache (cache_key, payload, fetched_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, fetched_at = datetime('now')`
    )
    .run(CACHE_KEY, JSON.stringify(bundle));

  return bundle;
}

async function fetchOfficialFeeds(): Promise<TrendItem[]> {
  const results = await Promise.allSettled(
    OFFICIAL_TREND_FEEDS.map(async (feed) => {
      const xml = await fetchText(feed.url);
      return officialRssToTrendItems(feed, xml);
    })
  );
  const out: TrendItem[] = [];
  results.forEach((result, index) => {
    if (result.status === "fulfilled") out.push(...result.value);
    else console.warn(`[trends] 공식 RSS 실패: ${OFFICIAL_TREND_FEEDS[index].name}`, result.reason);
  });
  if (!out.some((item) => item.text.startsWith("Anthropic:"))) {
    const anthropic = await fetchAnthropicNewsFallback().catch((err) => {
      console.warn("[trends] Anthropic 뉴스 fallback 실패:", err);
      return [];
    });
    out.push(...anthropic);
  }
  return out.slice(0, 40);
}

export function officialRssToTrendItems(feed: OfficialTrendFeed, xml: string): TrendItem[] {
  return parseRss(xml)
    .slice(0, 8)
    .filter((item) => isOfficialTrendRelevant(item.title))
    .map((item) => ({
      source: "official" as const,
      text: `${feed.name}: ${item.title}`,
      meta: item.pubDate ?? feed.name,
      url: item.link,
    }));
}

function isOfficialTrendRelevant(title: string): boolean {
  return /(AI|LLM|model|Claude|ChatGPT|OpenAI|Gemini|agent|API|developer|security|cloud|database|RAG|embedding|image|video|workflow|automation|release|launch|update|MCP|Copilot|GitHub|Hugging Face)/i.test(title);
}

async function fetchAnthropicNewsFallback(): Promise<TrendItem[]> {
  const html = await fetchText("https://www.anthropic.com/news");
  return anthropicNewsHtmlToTrendItems(html);
}

export function anthropicNewsHtmlToTrendItems(html: string): TrendItem[] {
  const out: TrendItem[] = [];
  const matches = html.matchAll(/<a\s+href="\/news\/([^"]+)"[\s\S]{0,900}?<time[^>]*>([^<]+)<\/time>[\s\S]{0,900}?<h[34][^>]*>([^<]+)<\/h[34]>/g);
  for (const match of matches) {
    const title = decodeHtmlText(match[3]);
    if (!isOfficialTrendRelevant(title)) continue;
    out.push({
      source: "official",
      text: `Anthropic: ${title}`,
      meta: decodeHtmlText(match[2]),
      url: `https://www.anthropic.com/news/${match[1]}`,
    });
    if (out.length >= 8) break;
  }
  return out;
}

function decodeHtmlText(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

// 0) Google 뉴스 KR — 국내 언론의 최근 AI 헤드라인
async function fetchGoogleNews(): Promise<TrendItem[]> {
  const results = await Promise.allSettled(
    GOOGLE_NEWS_QUERIES.map(async (query) => {
      const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=ko&gl=KR&ceid=KR:ko`;
      return googleNewsRssToTrendItems(await fetchText(url));
    })
  );
  const out: TrendItem[] = [];
  const seen = new Set<string>();
  results.forEach((result, index) => {
    if (result.status === "rejected") {
      console.warn(`[trends] Google 뉴스 실패: ${GOOGLE_NEWS_QUERIES[index]}`, result.reason);
      return;
    }
    for (const item of result.value) {
      const key = item.text.replace(/[^0-9a-z가-힣]/gi, "").toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  });
  if (out.length === 0 && results.every((result) => result.status === "rejected")) {
    throw new Error("Google 뉴스 전체 실패");
  }
  return out.slice(0, 40);
}

export function googleNewsRssToTrendItems(xml: string, limit = 12): TrendItem[] {
  return parseRss(xml)
    .slice(0, limit)
    .map((item) => {
      // 제목 끝의 " - 매체명"은 주제가 아니라 출처다 — meta로 옮긴다.
      const match = item.title.match(/^(.*\S)\s+-\s+([^-]{1,40})$/);
      const text = (match ? match[1] : item.title).trim();
      const publisher = match?.[2].trim();
      return {
        source: "news" as const,
        text,
        meta: [item.pubDate, publisher].filter(Boolean).join(" · ") || undefined,
        url: item.link,
      };
    })
    .filter((item) => item.text.length >= 8);
}

// 1) Google Trends — 한국 일일 인기 검색어 (공식 RSS)
// google-trends-api 패키지의 dailyTrends 엔드포인트는 구글이 폐기해 항상 실패했고,
// 운영 내내 RSS fallback으로만 동작했으므로 RSS를 본선으로 사용한다.
async function fetchGoogleTrends(): Promise<TrendItem[]> {
  const xml = await fetchText("https://trends.google.com/trending/rss?geo=KR");
  const itemMatches = xml.matchAll(/<item[\s\S]*?<\/item>/g);
  const out: TrendItem[] = [];
  for (const m of itemMatches) {
    const block = m[0];
    const title = pickXml(block, "title");
    if (!title) continue;
    const traffic = pickXml(block, "ht:approx_traffic");
    out.push({
      source: "google",
      text: title,
      meta: traffic ? `${traffic} searches (RSS)` : "RSS fallback",
      url: "https://trends.google.com/trending?geo=KR",
    });
  }
  return out.slice(0, 30);
}

// 2) 네이버 데이터랩 — 우리가 사전 등록한 IT/AI 키워드들의 한국 검색량 추이
async function fetchNaverDataLab(): Promise<TrendItem[]> {
  const id = process.env.NAVER_CLIENT_ID;
  const secret = process.env.NAVER_CLIENT_SECRET;
  if (!id || !secret) throw new Error("NAVER_CLIENT_ID/SECRET 환경변수 없음");

  const today = new Date();
  const start = new Date(today);
  start.setDate(today.getDate() - 30);
  const fmt = (d: Date) => d.toISOString().slice(0, 10);

  const out: TrendItem[] = [];
  const errors: string[] = [];

  for (const groupBatch of buildNaverKeywordGroupBatches(NAVER_KEYWORD_GROUPS)) {
    const res = await fetch("https://openapi.naver.com/v1/datalab/search", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Naver-Client-Id": id,
        "X-Naver-Client-Secret": secret,
      },
      body: JSON.stringify({
        startDate: fmt(start),
        endDate: fmt(today),
        timeUnit: "week",
        keywordGroups: groupBatch,
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    }).catch((err) => {
      errors.push(err instanceof Error ? err.message : String(err));
      return null;
    });

    if (!res) continue;
    if (!res.ok) {
      errors.push(`HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
      continue;
    }

    const data = (await res.json()) as {
      results?: { title: string; data: { period: string; ratio: number }[] }[];
    };

    for (const r of data.results ?? []) {
      const item = naverResultToTrendItem(r);
      if (item) out.push(item);
    }
  }

  if (out.length === 0 && errors.length > 0) {
    throw new Error(`네이버 데이터랩 전체 실패: ${errors.slice(0, 3).join(" / ")}`);
  }
  if (errors.length > 0) console.warn("[trends] 네이버 데이터랩 일부 실패:", errors);
  return out;
}

export function buildNaverKeywordGroupBatches(
  groups: NaverKeywordGroup[]
): NaverKeywordGroup[][] {
  const batches: NaverKeywordGroup[][] = [];
  for (let i = 0; i < groups.length; i += NAVER_DATALAB_BATCH_SIZE) {
    batches.push(groups.slice(i, i + NAVER_DATALAB_BATCH_SIZE));
  }
  return batches;
}

export function naverResultToTrendItem(result: {
  title: string;
  data: { period: string; ratio: number }[];
}): TrendItem | null {
  if (result.data.length === 0) return null;
  const recent = result.data.slice(-2);
  const ratio = recent[recent.length - 1]?.ratio ?? 0;
  const prev = recent.length > 1 ? recent[0].ratio : ratio;
  const delta = ratio - prev;
  const arrow = delta > 5 ? "↗ 급상승" : delta > 0 ? "↑ 상승" : delta < -5 ? "↘ 급하락" : "→ 보합";
  return {
    source: "naver",
    text: result.title,
    meta: `최근 검색량 ${ratio.toFixed(0)} (${arrow})`,
  };
}

// 3) Hacker News — RSS 기반 핫 글 (영어, 글로벌)
async function fetchHackerNews(): Promise<TrendItem[]> {
  // points=200은 하루 1~2건만 남아 신호가 안 됐다(2026-09-25 실측 1건). 100이면 10건대.
  const xml = await fetchText("https://hnrss.org/frontpage?points=100&count=50");
  const items = parseRss(xml).slice(0, 40);
  // AI/LLM/dev 관련만 필터 (한국어 블로그 주제로 변환할 가치 있는 것)
  const KEYWORDS = /\b(AI|LLM|GPT|Claude|Gemini|Anthropic|OpenAI|Perplexity|Cursor|Copilot|MCP|RAG|agent|prompt|model|coding|developer|programmer|startup|dev tool|productivity)/i;
  return items
    .filter((i) => KEYWORDS.test(i.title))
    .map((i) => ({
      source: "hackernews" as const,
      text: i.title,
      meta: i.pubDate ?? undefined,
      url: i.link,
    }));
}

// 4) GeekNews — 한국어 IT 커뮤니티
async function fetchGeekNews(): Promise<TrendItem[]> {
  const xml = await fetchText("https://feeds.feedburner.com/geeknews-feed");
  const items = parseRss(xml).slice(0, 25);
  return items.map((i) => ({
    source: "geeknews" as const,
    text: i.title,
    meta: i.pubDate ?? undefined,
    url: i.link,
  }));
}

// 단순 RSS/Atom 파서. 외부 라이브러리 없이 정규식.
// GeekNews가 Atom(<entry>, <link href>)으로 바뀐 뒤 <item>만 읽어 조용히 0건이었다(2026-09-25 발견).
export function parseRss(xml: string): { title: string; link: string; pubDate?: string }[] {
  const items: { title: string; link: string; pubDate?: string }[] = [];
  for (const m of xml.matchAll(/<item[\s>][\s\S]*?<\/item>/g)) {
    const block = m[0];
    const title = pickXml(block, "title");
    const link = pickXml(block, "link");
    const pubDate = pickXml(block, "pubDate");
    if (title) items.push({ title, link, pubDate });
  }
  for (const m of xml.matchAll(/<entry[\s>][\s\S]*?<\/entry>/g)) {
    const block = m[0];
    const title = pickXml(block, "title");
    const link = block.match(/<link\b[^>]*\bhref=['"]([^'"]+)['"]/)?.[1] ?? "";
    const pubDate = pickXml(block, "published") || pickXml(block, "updated");
    if (title) items.push({ title, link: decodeXmlEntities(link), pubDate: pubDate || undefined });
  }
  return items;
}

function pickXml(s: string, tag: string): string {
  const m = s.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
  if (!m) return "";
  let v = m[1].trim();
  // CDATA 제거
  const cdata = v.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  if (cdata) v = cdata[1];
  return decodeXmlEntities(v);
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
    headers: {
      "User-Agent":
        `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ${userAgentTag()}`,
    },
  });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return res.text();
}
