// posts.tistory_url 일회성 백필.
// 예약 발행은 등록 시점에 글 URL이 확정되지 않아 tistory_url이 비어 있다.
// 블로그 사이트맵에서 글 URL을 모아 제목을 조회한 뒤, URL이 없는 발행글과
// 제목 매칭으로 채운다. (이후에는 verify-published가 RSS로 자동 백필)
//
// 실행: npx tsx scripts/backfill-urls.ts

import "../envConfig";

import { blogUrl } from "../src/lib/blog-url";
import { userAgentTag } from "../src/lib/brand";

import { db } from "../src/lib/db";
import { resolveTitles } from "../src/lib/url-titles";
import { normalizeTitleForMatch } from "../src/lib/title-match";

const BLOG_URL = blogUrl();
// 자동 발행 글들의 글 번호 하한 — 그 이전 번호는 수동 발행 글이라 조회 생략.
const MIN_POST_ID = Number(process.env.BACKFILL_MIN_POST_ID ?? 250);

async function main() {
  const conn = db();

  const missing = conn
    .prepare(
      `SELECT p.id as post_id, d.title
       FROM posts p
       JOIN drafts d ON d.id = p.draft_id
       JOIN topics t ON t.id = d.topic_id
        WHERE (p.tistory_url IS NULL OR p.tistory_url = '')
          AND p.cancelled_at IS NULL
          AND t.status = 'published'`
    )
    .all() as { post_id: number; title: string | null }[];

  if (missing.length === 0) {
    console.log("URL이 비어 있는 발행글이 없습니다.");
    return;
  }
  console.log(`URL 백필 대상: ${missing.length}개`);

  const res = await fetch(`${BLOG_URL}/sitemap.xml`, {
    headers: { "User-Agent": userAgentTag() },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`sitemap HTTP ${res.status}`);
  const xml = await res.text();

  const postUrls = [...xml.matchAll(/<loc>(https?:\/\/[^<]+\/(\d+))<\/loc>/g)]
    .filter((m) => !m[1].includes("/m/") && Number(m[2]) >= MIN_POST_ID)
    .map((m) => m[1]);
  console.log(`사이트맵 글 URL(번호 ${MIN_POST_ID}+): ${postUrls.length}개 — 제목 조회 중...`);

  const titles = await resolveTitles(postUrls);

  const byTitle = new Map<string, string>();
  for (const [url, title] of Object.entries(titles)) {
    if (!title) continue;
    const key = normalizeTitleForMatch(title);
    if (key && !byTitle.has(key)) byTitle.set(key, url);
  }

  let filled = 0;
  const update = conn.prepare("UPDATE posts SET tistory_url = ? WHERE id = ?");
  for (const row of missing) {
    if (!row.title) continue;
    const url = byTitle.get(normalizeTitleForMatch(row.title));
    if (!url) {
      console.log(`  매칭 실패: ${row.title}`);
      continue;
    }
    update.run(url, row.post_id);
    filled++;
  }
  console.log(`백필 완료: ${filled}/${missing.length}개`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
