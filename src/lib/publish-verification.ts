import { db } from "./db";
import { transitionTopicStatus } from "./topic-state";
import { normalizeTitleForMatch } from "./title-match";
import { requestIndexing, isIndexingConfigured } from "./indexing";
import { requestNaverIndexing, isNaverIndexingConfigured } from "./naver-indexing";
import { ensureStrategyMeasurementsForPost } from "./strategy-measurements";
import { upsertExperimentSnapshot } from "./experiment-log";
import { blogUrl } from "./blog-url";
import { userAgentTag } from "./brand";

const VERIFY_TIMEOUT = 5000;

export interface PublishVerificationResult {
  checked: number;
  verified: number;
  remaining: number;
  urlsBackfilled: number;
  indexRequested: number; // 구글 색인 요청에 성공한 URL 수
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
  const due = conn
    .prepare(
      `SELECT t.id as topic_id, d.id as draft_id, d.title, p.id as post_id, p.tistory_url
       FROM topics t
       JOIN drafts d ON d.topic_id = t.id
       JOIN posts p ON p.draft_id = d.id
        WHERE t.status = 'scheduled'
          AND p.scheduled_at IS NOT NULL
          AND p.cancelled_at IS NULL
          AND datetime(p.scheduled_at) <= datetime('now')
       ORDER BY p.scheduled_at
       LIMIT ?`
    )
    .all(limit) as { topic_id: number; draft_id: number; title: string | null; post_id: number; tistory_url: string | null }[];

  throwIfAborted(options.signal);
  // RSS는 보조 근거다 — 미설정(blogUrl() throw)이나 네트워크 실패면 URL 확인만으로 판정한다.
  const rssText = await fetchRssText(options.signal).catch(() => null);
  throwIfAborted(options.signal);
  let verified = 0;
  // 방금 '발행됨'으로 확정된 글의 URL — 루프 후 구글 색인을 요청한다.
  const newlyLiveUrls: string[] = [];

  for (const [index, item] of due.entries()) {
    throwIfAborted(options.signal);
    const ok =
      (item.tistory_url ? await verifyUrl(item.tistory_url, options.signal).catch(() => false) : false) ||
      (rssText && item.title
        ? rssText.includes(escapeXmlText(item.title)) || rssText.includes(item.title)
        : false);
    throwIfAborted(options.signal);
    if (ok) {
      const published = conn
        .prepare(
          `UPDATE posts SET published_at = datetime('now')
           WHERE id = ? AND cancelled_at IS NULL`
        )
        .run(item.post_id);
      if (published.changes === 1) {
        transitionTopicStatus(conn, item.topic_id, "published");
        ensureStrategyMeasurementsForPost(conn, {
          postId: item.post_id,
          draftId: item.draft_id,
          topicId: item.topic_id,
          tistoryUrl: item.tistory_url,
          publishedAt: new Date().toISOString(),
        });
        upsertExperimentSnapshot(conn, item.topic_id);
        verified++;
        if (item.tistory_url) newlyLiveUrls.push(item.tistory_url);
      }
    }
    options.onProgress?.(index + 1, due.length, `발행 확인 ${index + 1}/${due.length}`);
  }

  // RSS의 제목↔URL 매핑으로 posts.tistory_url 백필.
  // 예약 발행은 등록 시점에 글 URL이 확정되지 않아 비어 있는데,
  // 이 URL이 있어야 내부 링크 후보로 쓸 수 있다.
  const urlsBackfilled = rssText ? backfillUrlsFromRss(conn, rssText) : 0;
  if (urlsBackfilled > 0) {
    conn.exec(`UPDATE strategy_measurements
              SET tistory_url = (SELECT p.tistory_url FROM posts p WHERE p.id = strategy_measurements.post_id)
              WHERE (tistory_url IS NULL OR tistory_url = '')`);
  }

  // 방금 발행 확정된 글을 구글·네이버에 색인 요청 (설정돼 있을 때만, 완전 fail-safe).
  // URL이 비어 있던 글은 위 백필로 채워졌을 수 있으니 DB에서 다시 모은다.
  const urls = new Set(newlyLiveUrls.filter(Boolean));
  if (verified > 0 && urls.size < verified) {
    const recent = conn
      .prepare(
        `SELECT p.tistory_url FROM posts p
         JOIN drafts d ON d.id = p.draft_id
         JOIN topics t ON t.id = d.topic_id
          WHERE t.status = 'published'
            AND p.tistory_url IS NOT NULL AND p.tistory_url != ''
            AND p.cancelled_at IS NULL
         ORDER BY p.scheduled_at DESC
         LIMIT ?`
      )
      .all(verified) as { tistory_url: string }[];
    for (const r of recent) urls.add(r.tistory_url);
  }

  let indexRequested = 0;
  if (isIndexingConfigured()) {
    for (const url of urls) {
      throwIfAborted(options.signal);
      const res = await requestIndexing(url);
      if (res.ok) indexRequested++;
    }
  }

  // 네이버 IndexNow — 일괄 요청 (색인률 38% 개선용). 구글과 독립적으로 동작.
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
          AND datetime(p.scheduled_at) <= datetime('now')`
    )
    .get() as { count: number };

  return { checked: due.length, verified, remaining: remaining.count, urlsBackfilled, indexRequested, naverIndexRequested };
}

// RSS <item>의 (title, link) 쌍을 추출해, URL이 비어 있는 발행글과 제목 매칭으로 채운다.
function backfillUrlsFromRss(conn: ReturnType<typeof db>, rssText: string): number {
  const items = parseRssItems(rssText);
  if (items.length === 0) return 0;

  const byTitle = new Map<string, string>();
  for (const item of items) {
    const key = normalizeTitleForMatch(item.title);
    if (key && !byTitle.has(key)) byTitle.set(key, item.link);
  }

  const missing = conn
    .prepare(
      `SELECT p.id as post_id, d.title
       FROM posts p
       JOIN drafts d ON d.id = p.draft_id
       JOIN topics t ON t.id = d.topic_id
        WHERE (p.tistory_url IS NULL OR p.tistory_url = '')
          AND p.cancelled_at IS NULL
          AND t.status IN ('scheduled', 'published')`
    )
    .all() as { post_id: number; title: string | null }[];

  let filled = 0;
  const update = conn.prepare("UPDATE posts SET tistory_url = ? WHERE id = ?");
  for (const row of missing) {
    if (!row.title) continue;
    const url = byTitle.get(normalizeTitleForMatch(row.title));
    if (!url) continue;
    update.run(url, row.post_id);
    filled++;
  }
  return filled;
}

function parseRssItems(rssText: string): { title: string; link: string }[] {
  const out: { title: string; link: string }[] = [];
  for (const m of rssText.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const block = m[1];
    const title = block.match(/<title>([\s\S]*?)<\/title>/)?.[1]?.trim();
    const link = block.match(/<link>([\s\S]*?)<\/link>/)?.[1]?.trim();
    if (title && link && /tistory\.com\/\d+/.test(link)) {
      out.push({ title, link });
    }
  }
  return out;
}

async function verifyUrl(url: string, signal?: AbortSignal): Promise<boolean> {
  const head = await fetch(url, {
    method: "HEAD",
    signal: timeoutSignal(signal),
  }).catch(() => null);
  if (head?.ok) return true;

  const get = await fetch(url, {
    method: "GET",
    signal: timeoutSignal(signal),
    headers: {
      "User-Agent": userAgentTag(),
    },
  });
  return get.ok;
}

async function fetchRssText(signal?: AbortSignal): Promise<string> {
  const res = await fetch(`${blogUrl()}/rss`, {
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

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
