import { db } from "./db";
import { blogUrl } from "./blog-url";
import { userAgentTag } from "./brand";
import { CATEGORY_OPTIONS } from "./categories";

// 블로그에 공개된 글 전체의 색인 (사이트맵 → 글 페이지).
//
// topics/posts 테이블은 이 도구로 만든 글만 안다. 2026-10 점검 때 로컬 topics는 77건,
// 블로그의 기술 글은 ~460건이었다. 그래서 주제 추천이 이미 1~2위에 있는 글
// ("제 쪽 오류로…" /488)과 같은 주제를 다시 만들었고(/628), 내부 링크는 유입 상위 글을
// 한 번도 가리키지 못했다. 이 색인이 그 빈자리를 채운다.

export interface BlogIndexRow {
  url: string;
  title: string;
  /** CATEGORY_OPTIONS 표기로 맞춘 카테고리. 매칭되지 않으면 블로그 원문 표기. */
  category: string;
  tags: string[];
  publishedAt: string | null;
  bodyChars: number | null;
}

export interface BlogIndexSyncResult {
  sitemapUrls: number;
  fetched: number;
  failed: number;
  removed: number;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

// 기술 글 판정 — 일상·공지 글은 중복 판정과 내부 링크 대상이 아니다.
const TECH_ROOTS = ["AI & LLM", "개발 & 기술", "IT 트렌드 & 뉴스"];

const CATEGORY_BY_KEY = new Map(CATEGORY_OPTIONS.map((option) => [categoryKey(option), option]));

function categoryKey(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

// 구분자만 다른 게 아니라 단어가 다른 블로그 카테고리 (2026-10 전수 확인 시 1개).
const BLOG_CATEGORY_ALIASES: Record<string, (typeof CATEGORY_OPTIONS)[number]> = {
  [categoryKey("IT 트렌드 & 뉴스/컨퍼런스 및 행사")]: "IT 트렌드 & 뉴스/컨퍼런스 · 행사",
};

/** 블로그 표기("AI & LLM/ChatGPT & OpenAI")를 CATEGORY_OPTIONS 표기로 맞춘다. */
export function normalizeBlogCategory(raw: string): string {
  const trimmed = raw.trim();
  const key = categoryKey(trimmed);
  return CATEGORY_BY_KEY.get(key) ?? BLOG_CATEGORY_ALIASES[key] ?? trimmed;
}

export function isTechCategory(category: string): boolean {
  const key = categoryKey(category);
  return TECH_ROOTS.some((root) => key.startsWith(categoryKey(root)));
}

export function parseSitemapPostUrls(xml: string, origin: string): string[] {
  const urls = new Set<string>();
  for (const match of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) {
    try {
      const url = new URL(decodeEntities(match[1]));
      // 글 주소만 (카테고리·태그·페이지 목록 제외). 티스토리 글 주소는 /<숫자>다.
      if (url.origin === origin && /^\/\d+$/.test(url.pathname)) urls.add(`${url.origin}${url.pathname}`);
    } catch {
      // 깨진 <loc>는 건너뛴다.
    }
  }
  return [...urls];
}

export function parseBlogPostHtml(html: string): Omit<BlogIndexRow, "url"> | null {
  const title = decodeEntities(
    html.match(/<meta\s+property="og:title"\s+content="([^"]*)"/i)?.[1] ??
      html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.split("::")[0] ??
      ""
  ).trim();
  if (!title) return null;
  const category = normalizeBlogCategory(decodeEntities(html.match(/class="category">([^<]*)</)?.[1] ?? ""));
  const tags = [...html.matchAll(/rel="tag">([^<]*)</g)].map((m) => decodeEntities(m[1]).trim()).filter(Boolean);
  const publishedAt = html.match(/article:published_time"\s+content="([^"]+)"/)?.[1] ?? null;
  // 본문 길이 — 얇은 옛 글(수백 자)을 내부 링크 대상에서 거르는 데만 쓴다. 스킨 마커가 없으면 모른다.
  // 마커는 태그 속성이라 그 태그가 닫힌 뒤부터, 끝 마커는 그 태그가 열리기 전까지 잘라야 한다.
  const marker = html.indexOf('class="contents_style"');
  const start = marker >= 0 ? html.indexOf(">", marker) + 1 : -1;
  const endMarker = start > 0 ? html.indexOf("container_postbtn", start) : -1;
  const end = endMarker > 0 ? html.lastIndexOf("<", endMarker) : -1;
  const bodyChars = start >= 0 && end > start
    ? decodeEntities(
        html.slice(start, end)
          .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
          .replace(/<[^>]+>/g, " ")
      ).replace(/\s+/g, "").length
    : null;
  return { title, category, tags, publishedAt, bodyChars };
}

/**
 * 사이트맵과 색인을 맞춘다 — 새 글은 받아오고, 사이트맵에서 빠진 글(삭제·비공개)은 지운다.
 * 한 번에 받는 글 수를 제한해 첫 동기화가 주제 추천을 오래 붙잡지 않게 한다(나머지는 다음 실행).
 */
export async function syncBlogIndex(options: {
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
  maxFetch?: number;
  concurrency?: number;
} = {}): Promise<BlogIndexSyncResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const origin = new URL(blogUrl()).origin;
  const headers = {
    "User-Agent": `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ${userAgentTag()}`,
  };
  const res = await fetchImpl(`${origin}/sitemap.xml`, {
    headers,
    signal: withTimeout(options.signal, 15_000),
  });
  if (!res.ok) throw new Error(`sitemap ${res.status}`);
  const urls = parseSitemapPostUrls(await res.text(), origin);
  // 빈 사이트맵을 그대로 믿으면 색인이 통째로 지워진다 — 일시 장애로 보고 아무것도 바꾸지 않는다.
  if (urls.length === 0) throw new Error("sitemap has no post URLs");

  const conn = db();
  const known = new Set(
    (conn.prepare("SELECT url FROM blog_posts").all() as { url: string }[]).map((row) => row.url)
  );
  const live = new Set(urls);
  const stale = [...known].filter((url) => !live.has(url));
  const removeStmt = conn.prepare("DELETE FROM blog_posts WHERE url = ?");
  conn.transaction(() => stale.forEach((url) => removeStmt.run(url)))();

  // 최신 글부터 — 사이트맵은 글 번호 순서가 보장되지 않는다.
  const missing = urls
    .filter((url) => !known.has(url))
    .sort((a, b) => postNumber(b) - postNumber(a))
    .slice(0, options.maxFetch ?? 150);
  const upsert = conn.prepare(
    `INSERT INTO blog_posts (url, title, category, tags, published_at, body_chars, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(url) DO UPDATE SET title = excluded.title, category = excluded.category,
       tags = excluded.tags, published_at = excluded.published_at,
       body_chars = excluded.body_chars, fetched_at = datetime('now')`
  );
  let fetched = 0;
  let failed = 0;
  const queue = [...missing];
  const worker = async () => {
    for (let url = queue.shift(); url; url = queue.shift()) {
      options.signal?.throwIfAborted();
      try {
        const page = await fetchImpl(url, { headers, signal: withTimeout(options.signal, 10_000) });
        const parsed = page.ok ? parseBlogPostHtml(await page.text()) : null;
        if (!parsed) {
          failed++;
          continue;
        }
        upsert.run(url, parsed.title, parsed.category, parsed.tags.join(","), parsed.publishedAt, parsed.bodyChars);
        fetched++;
      } catch (error) {
        if (options.signal?.aborted) throw error;
        failed++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 4) }, worker));
  return { sitemapUrls: urls.length, fetched, failed, removed: stale.length };
}

export function listBlogIndex(options: { techOnly?: boolean } = {}): BlogIndexRow[] {
  const rows = db()
    .prepare(
      `SELECT url, title, category, tags, published_at, body_chars FROM blog_posts
       WHERE title IS NOT NULL AND title != '' ORDER BY url`
    )
    .all() as {
      url: string;
      title: string;
      category: string | null;
      tags: string | null;
      published_at: string | null;
      body_chars: number | null;
    }[];
  return rows
    .map((row) => ({
      url: row.url,
      title: row.title,
      category: row.category ?? "",
      tags: (row.tags ?? "").split(",").map((tag) => tag.trim()).filter(Boolean),
      publishedAt: row.published_at,
      bodyChars: row.body_chars,
    }))
    .filter((row) => !options.techOnly || isTechCategory(row.category))
    .sort((a, b) => postNumber(b.url) - postNumber(a.url));
}

// 작업 취소와 요청별 시간 제한을 함께 건다 — 한 글이 응답을 안 주면 추천 전체가 멈춘다.
function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function postNumber(url: string): number {
  return Number(url.match(/\/(\d+)$/)?.[1] ?? 0);
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&middot;/g, "·")
    .replace(/&rarr;/g, "→")
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}
