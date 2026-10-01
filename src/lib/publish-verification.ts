import { db } from "./db";
import { transitionTopicStatus } from "./topic-state";
import { requestNaverIndexing, isNaverIndexingConfigured } from "./naver-indexing";
import { ensureStrategyMeasurementsForPost } from "./strategy-measurements";
import { upsertExperimentSnapshot } from "./experiment-log";
import { blogUrl } from "./blog-url";
import { userAgentTag } from "./brand";

const VERIFY_TIMEOUT = 5000;
const VERIFY_BACKOFF_MS = 5 * 60_000;
// Uncertain submissions and unhanded drafts require their dedicated resolution workflow.
const NO_UNRESOLVED_EFFECT = `NOT EXISTS (
  SELECT 1 FROM publish_job_items pji WHERE pji.draft_id = d.id
    AND (pji.status IN ('pending', 'running', 'submitting', 'uncertain')
      OR (pji.mode = 'draft' AND pji.handoff_at IS NULL AND pji.status = 'scheduled'))
)`;

export interface PublishVerificationResult {
  checked: number;
  verified: number;
  remaining: number;
  urlsBackfilled: number;
  naverIndexRequested: number; // 네이버 IndexNow 접수된 URL 수
}

export interface PublishVerificationOptions {
  signal?: AbortSignal;
  onProgress?: (current: number, total: number, message: string) => void;
}

export async function markVerifiedPublished(
  conn: ReturnType<typeof db>,
  limit = 10,
  options: PublishVerificationOptions = {}
): Promise<PublishVerificationResult> {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("limit must be a positive integer");
  limit = Math.min(limit, 100);
  const nowMs = Date.now();
  const due = conn
    .prepare(
      `SELECT t.id as topic_id, d.id as draft_id, d.title, p.id as post_id, p.tistory_url
       FROM topics t
       JOIN drafts d ON d.topic_id = t.id
       JOIN posts p ON p.draft_id = d.id
       LEFT JOIN settings v ON v.key = 'publish.verify:' || p.id
        WHERE t.status = 'scheduled'
          AND p.scheduled_at IS NOT NULL
          AND p.cancelled_at IS NULL
          AND p.published_at IS NULL
          AND ${NO_UNRESOLVED_EFFECT}
          AND COALESCE(CAST(v.value AS INTEGER), 0) <= ?
       ORDER BY COALESCE(CAST(v.value AS INTEGER), 0), p.id
       LIMIT ?`
    )
    .all(nowMs, limit) as { topic_id: number; draft_id: number; title: string | null; post_id: number; tistory_url: string | null }[];

  throwIfAborted(options.signal);
  // Public proof must belong to the configured blog; network failures are inconclusive.
  const rssText = await fetchRssText(options.signal).catch(() => null);
  const rssItems = rssText ? parseRssItems(rssText) : [];
  throwIfAborted(options.signal);
  let verified = 0;
  // 방금 발행이 확인된 URL만 네이버 IndexNow의 요청 후보로 사용한다.
  const newlyLiveUrls: string[] = [];
  let urlsBackfilled = 0;

  for (const [index, item] of due.entries()) {
    throwIfAborted(options.signal);
    // Persist before I/O so interruptions and persistent misses cannot starve later rows.
    conn.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`)
      .run(`publish.verify:${item.post_id}`, String(Date.now() + VERIFY_BACKOFF_MS));
    const rssUrl = matchingRssUrl(rssItems, item.title, item.tistory_url);
    const publicUrl = rssUrl || (item.tistory_url && item.title &&
      await verifyUrl(item.tistory_url, item.title, options.signal).catch(() => false) ? item.tistory_url : null);
    throwIfAborted(options.signal);
    if (publicUrl) {
      // Handed-off drafts go live whenever the operator schedules them, so public proof wins over the planned time.
      const publishedAt = (rssUrl && rssItems.find((rss) => rss.link === rssUrl)?.publishedAt) || sqliteNow();
      const changed = conn.transaction(() => {
        if (!hasUnambiguousProofOwner(conn, item, publicUrl)) return false;
        const published = conn
          .prepare(
            `UPDATE posts SET published_at = ?, tistory_url = ?
             WHERE id = ? AND cancelled_at IS NULL AND published_at IS NULL
               AND tistory_url IS ?
               AND EXISTS (SELECT 1 FROM drafts d JOIN topics t ON t.id = d.topic_id
                 WHERE d.id = posts.draft_id AND d.title IS ?
                   AND t.status = 'scheduled' AND ${NO_UNRESOLVED_EFFECT})`
          )
          .run(publishedAt, publicUrl, item.post_id, item.tistory_url, item.title);
        if (published.changes === 1) {
          transitionTopicStatus(conn, item.topic_id, "published");
          ensureStrategyMeasurementsForPost(conn, {
            postId: item.post_id,
            draftId: item.draft_id,
            topicId: item.topic_id,
            tistoryUrl: publicUrl,
            publishedAt,
          });
          upsertExperimentSnapshot(conn, item.topic_id);
          conn.prepare("DELETE FROM settings WHERE key = ?").run(`publish.verify:${item.post_id}`);
        }
        return published.changes === 1;
      }).immediate();
      if (changed) {
        verified++;
        if (!item.tistory_url) urlsBackfilled++;
        newlyLiveUrls.push(publicUrl);
      }
    }
    options.onProgress?.(index + 1, due.length, `발행 확인 ${index + 1}/${due.length}`);
  }

  // RSS의 제목↔URL 매핑으로 posts.tistory_url 백필.
  // 예약 발행은 등록 시점에 글 URL이 확정되지 않아 비어 있는데,
  // 이 URL이 있어야 내부 링크 후보로 쓸 수 있다.
  urlsBackfilled += rssText ? backfillUrlsFromRss(conn, rssText) : 0;
  if (urlsBackfilled > 0) {
    conn.exec(`UPDATE strategy_measurements
              SET tistory_url = (SELECT p.tistory_url FROM posts p WHERE p.id = strategy_measurements.post_id)
              WHERE (tistory_url IS NULL OR tistory_url = '')`);
  }

  // Google Indexing API는 일반 블로그용이 아니므로 호출하지 않는다.
  // Google 검색 등록은 사이트맵과 Search Console의 URL 검사로 확인한다.
  const urls = new Set(newlyLiveUrls.filter(Boolean));
  // 네이버 IndexNow 접수는 실제 색인 완료를 보장하지 않는다.
  let naverIndexRequested = 0;
  if (isNaverIndexingConfigured() && urls.size > 0) {
    throwIfAborted(options.signal);
    const res = await requestNaverIndexing([...urls]);
    if (res.ok) naverIndexRequested = urls.size;
    else if (!res.skipped) console.warn(`[naver-indexing] ${res.detail}`);
  }

  const remaining = conn
    .prepare(
      `SELECT COUNT(*) as count
       FROM topics t
       JOIN drafts d ON d.topic_id = t.id
       JOIN posts p ON p.draft_id = d.id
        WHERE t.status = 'scheduled'
          AND p.scheduled_at IS NOT NULL
          AND p.cancelled_at IS NULL
          AND p.published_at IS NULL
          AND ${NO_UNRESOLVED_EFFECT}
          AND datetime(p.scheduled_at) <= datetime('now')`
    )
    .get() as { count: number };

  return { checked: due.length, verified, remaining: remaining.count, urlsBackfilled, naverIndexRequested };
}

// RSS <item>의 (title, link) 쌍을 추출해, URL이 비어 있는 발행글과 제목 매칭으로 채운다.
function backfillUrlsFromRss(conn: ReturnType<typeof db>, rssText: string): number {
  const items = parseRssItems(rssText);
  if (items.length === 0) return 0;

  const missing = conn
    .prepare(
      `SELECT p.id as post_id, d.title, p.tistory_url
       FROM posts p
       JOIN drafts d ON d.id = p.draft_id
       JOIN topics t ON t.id = d.topic_id
        WHERE (p.tistory_url IS NULL OR p.tistory_url = '')
          AND p.cancelled_at IS NULL
          AND t.status = 'published'
          AND ${NO_UNRESOLVED_EFFECT}`
    )
    .all() as { post_id: number; title: string | null; tistory_url: string | null }[];

  let filled = 0;
  const update = conn.prepare(`UPDATE posts SET tistory_url = ?
    WHERE id = ? AND tistory_url IS ? AND cancelled_at IS NULL
      AND EXISTS (SELECT 1 FROM drafts d JOIN topics t ON t.id = d.topic_id
        WHERE d.id = posts.draft_id AND d.title IS ? AND t.status = 'published'
          AND ${NO_UNRESOLVED_EFFECT})`);
  for (const row of missing) {
    if (!row.title) continue;
    const url = matchingRssUrl(items, row.title, null);
    if (!url) continue;
    filled += conn.transaction(() => {
      if (!hasUnambiguousProofOwner(conn, row, url)) return 0;
      return update.run(url, row.post_id, row.tistory_url, row.title).changes;
    }).immediate();
  }
  return filled;
}

function parseRssItems(rssText: string): { title: string; link: string; publishedAt: string | null }[] {
  const out: { title: string; link: string; publishedAt: string | null }[] = [];
  const feed = rssText.replace(/<(description|content:encoded)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  for (const m of feed.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const block = m[1];
    const title = block.match(/<title>([\s\S]*?)<\/title>/)?.[1]?.trim();
    const link = block.match(/<link>([\s\S]*?)<\/link>/)?.[1]?.trim();
    const url = link ? articleUrl(decodeXml(link)) : null;
    const pubDate = new Date(block.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1]?.trim() ?? "");
    if (title && url) {
      out.push({ title, link: url, publishedAt: Number.isNaN(pubDate.getTime()) ? null : sqliteTime(pubDate) });
    }
  }
  return out;
}

function sqliteTime(date: Date): string {
  return date.toISOString().slice(0, 19).replace("T", " ");
}

function sqliteNow(): string {
  return sqliteTime(new Date());
}

async function verifyUrl(url: string, title: string, signal?: AbortSignal): Promise<boolean> {
  const expected = articleUrl(url);
  if (!expected) return false;
  const get = await fetch(url, {
    method: "GET",
    redirect: "error",
    signal: timeoutSignal(signal),
    headers: {
      "User-Agent": userAgentTag(),
    },
  });
  if (!get.ok || articleUrl(get.url) !== expected) return false;
  const html = await get.text();
  const meta = new Map<string, string>();
  for (const tag of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = new Map([...tag[0].matchAll(/([\w:-]+)\s*=\s*(["'])([\s\S]*?)\2/g)]
      .map((match) => [match[1].toLowerCase(), match[3]]));
    const name = attrs.get("property") ?? attrs.get("name");
    if (name && attrs.has("content")) meta.set(name.toLowerCase(), attrs.get("content")!);
  }
  return meta.get("og:type") === "article" && articleUrl(decodeXml(meta.get("og:url") ?? "")) === expected &&
    titleForProof(meta.get("og:title") ?? "") === titleForProof(title);
}

async function fetchRssText(signal?: AbortSignal): Promise<string> {
  const res = await fetch(`${blogUrl()}/rss`, {
    redirect: "error",
    signal: timeoutSignal(signal),
    headers: {
      "User-Agent": userAgentTag(),
    },
  });
  if (!res.ok) throw new Error(`RSS HTTP ${res.status}`);
  return res.text();
}

function timeoutSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(VERIFY_TIMEOUT);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new Error("Job cancelled");
}

function articleUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.origin !== new URL(blogUrl()).origin || url.username || url.password ||
      !/^\/(?:[1-9]\d*|entry\/[^/]+)\/?$/.test(url.pathname)) return null;
    return `${url.origin}${url.pathname.replace(/\/$/, "")}`;
  } catch { return null; }
}

function matchingRssUrl(items: { title: string; link: string }[], title: string | null, url: string | null): string | null {
  const key = titleForProof(title ?? "");
  if (!key) return null;
  const matches = new Set(items.filter((item) => titleForProof(item.title) === key).map((item) => item.link));
  const candidate = url ? articleUrl(url) : matches.size === 1 ? [...matches][0] : null;
  if (!candidate || !matches.has(candidate)) return null;
  return items.some((item) => item.link === candidate && titleForProof(item.title) !== key) ? null : candidate;
}

function titleForProof(value: string): string {
  return decodeXml(value).replace(/\s+/gu, " ").trim();
}

function hasUnambiguousProofOwner(
  conn: ReturnType<typeof db>,
  candidate: { post_id: number; title: string | null; tistory_url: string | null },
  url: string
): boolean {
  const others = conn.prepare(
    `SELECT d.title, p.tistory_url FROM posts p JOIN drafts d ON d.id = p.draft_id
     WHERE p.id != ? AND (p.cancelled_at IS NULL OR p.published_at IS NOT NULL)`
  ).all(candidate.post_id) as { title: string | null; tistory_url: string | null }[];
  // A known URL disambiguates duplicate titles, but a title-only backfill must be unique.
  return !others.some((other) => articleUrl(other.tistory_url ?? "") === articleUrl(url) ||
    (!candidate.tistory_url && titleForProof(other.title ?? "") === titleForProof(candidate.title ?? "")));
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  mdash: "—", ndash: "–", middot: "·", hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
};

function decodeXml(value: string): string {
  const cdata = value.trim().match(/^<!\[CDATA\[([\s\S]*)\]\]>$/);
  if (cdata) return cdata[1];
  const decodeOnce = (text: string) => text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, code: string) => {
    if (code.startsWith("#")) {
      const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : entity;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? entity;
  });
  // Tistory RSS escapes titles twice (`&amp;mdash;`), so one pass leaves `&mdash;` behind.
  const once = decodeOnce(value);
  return (once === value ? once : decodeOnce(once)).trim();
}
