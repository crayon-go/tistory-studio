import { db } from "./db";
import { userAgentTag } from "./brand";

interface CachedTitle {
  url: string;
  title: string | null;
  fetched_at: string;
}

// 1순위: 우리가 발행한 글 (posts 테이블의 tistory_url ↔ drafts.title)
function lookupFromPublished(url: string): string | null {
  const row = db()
    .prepare(
      `SELECT d.title FROM posts p
       JOIN drafts d ON d.id = p.draft_id
       WHERE (p.tistory_url = ? OR p.tistory_url LIKE ?)
         AND p.cancelled_at IS NULL
       LIMIT 1`
    )
    .get(url, `${url}%`) as { title: string } | undefined;
  return row?.title ?? null;
}

// 2순위: 캐시
function lookupCache(url: string, maxAgeDays = 30): CachedTitle | null {
  const row = db()
    .prepare(
      "SELECT url, title, fetched_at FROM url_titles WHERE url = ? AND fetched_at > datetime('now', ?)"
    )
    .get(url, `-${maxAgeDays} days`) as CachedTitle | undefined;
  return row ?? null;
}

function saveCache(url: string, title: string | null) {
  db()
    .prepare(
      `INSERT INTO url_titles (url, title, fetched_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(url) DO UPDATE SET title = excluded.title, fetched_at = datetime('now')`
    )
    .run(url, title);
}

// 3순위: HTML fetch로 <title> 추출
async function fetchTitleFromUrl(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      headers: {
        // 티스토리는 User-Agent 없으면 막을 수 있음
        "User-Agent":
          `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ${userAgentTag()}`,
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const html = await res.text();

    // <meta property="og:title" content="..."> 우선
    const og = html.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i);
    if (og?.[1]) return decodeEntities(og[1]).trim();

    // 폴백: <title>
    const m = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (m?.[1]) {
      // "글제목 :: 블로그명" 형태에서 앞부분만
      return decodeEntities(m[1]).split("::")[0].trim();
    }
    return null;
  } catch {
    return null;
  }
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

export async function resolveTitles(urls: string[]): Promise<Record<string, string | null>> {
  const result: Record<string, string | null> = {};

  // 1차 + 2차: 동기적으로 해결 가능한 것 먼저
  const toFetch: string[] = [];
  for (const url of urls) {
    const fromPub = lookupFromPublished(url);
    if (fromPub) {
      result[url] = fromPub;
      continue;
    }
    const cached = lookupCache(url);
    if (cached) {
      result[url] = cached.title;
      continue;
    }
    toFetch.push(url);
  }

  // 3차: 외부 fetch는 동시성 제한 두고 처리. 한도 넘은 건 캐시 저장 ❌
  // (다음 호출 때 다시 시도하도록)
  const FETCH_LIMIT = 100; // 한 호출당 최대 신규 fetch 수
  const CONCURRENCY = 8;
  const targets = toFetch.slice(0, FETCH_LIMIT);

  for (let i = 0; i < targets.length; i += CONCURRENCY) {
    const batch = targets.slice(i, i + CONCURRENCY);
    const fetched = await Promise.all(
      batch.map(async (url) => ({ url, title: await fetchTitleFromUrl(url) }))
    );
    for (const { url, title } of fetched) {
      // 실패(null)도 캐시해 반복 호출 때 같은 외부 URL을 계속 긁지 않게 한다.
      saveCache(url, title);
      result[url] = title;
    }
  }

  // limit 넘은 건 일단 null 반환 (캐시는 안 건드림 → 다음 호출에서 자동 시도)
  for (const url of toFetch.slice(FETCH_LIMIT)) {
    result[url] = null;
  }

  return result;
}
