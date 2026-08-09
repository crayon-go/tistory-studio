// 특정 draft의 실제 발행 플로우를 재현해 '레이어가 안 닫히는' 원인을 진단한다.
//   npx tsx scripts/tistory-diagnose-draft.ts <draftId>
// 실제 uploadScheduledPost를 headful로 호출한다. 예약이 실제로 걸릴 수 있으므로
// 실행 후 관리자에서 확인/삭제할 것. 예약 시각은 넉넉히 미래로 잡는다.

import "../envConfig";
import { db, getAdsenseConfig } from "../src/lib/db";
import { normalizeDraftStructure } from "../src/lib/draft-structure";
import { buildPublishHtml } from "../src/lib/publish-plan";
import { insertInArticleAds } from "../src/lib/article-enhance";
import { ensureSelectedThumbnailValid } from "../src/lib/thumbnail-cache";
import { uploadScheduledPost } from "../src/lib/tistory-publish";
import { PUBLISH_HOME_TOPIC } from "../src/lib/publish-batch";

async function main() {
  const draftId = Number(process.argv[2]);
  if (!Number.isInteger(draftId)) {
    console.error("사용법: npx tsx scripts/tistory-diagnose-draft.ts <draftId>");
    process.exit(1);
  }
  // headful 강제 — 화면을 보면서 어디서 막히는지 확인.
  process.env.TISTORY_HEADFUL = "1";

  const conn = db();
  const row = conn.prepare(
    `SELECT d.id, d.title, d.body_md, d.tags, d.meta_description, d.selected_thumbnail_key,
            d.tistory_category, t.category
       FROM drafts d JOIN topics t ON t.id = d.topic_id WHERE d.id = ?`
  ).get(draftId) as {
    id: number; title: string; body_md: string | null; tags: string | null;
    meta_description: string | null; selected_thumbnail_key: string | null;
    tistory_category: string | null; category: string;
  } | undefined;
  if (!row) { console.error(`draft ${draftId} 없음`); process.exit(1); }

  console.log(`진단 대상: "${row.title}" (draft ${row.id})`);
  const bodyMd = normalizeDraftStructure(row.body_md ?? "").bodyMd;
  const category = row.tistory_category ?? row.category ?? null;
  const thumbnail = await ensureSelectedThumbnailValid(conn, row.id, row.selected_thumbnail_key);
  if (!thumbnail.ok) {
    console.error("썸네일 검증 실패:", thumbnail.error);
    process.exit(1);
  }
  const html = insertInArticleAds(buildPublishHtml(bodyMd, row.meta_description), getAdsenseConfig());

  // 예약 시각: 3일 뒤 오후 3시 (충돌 회피, 과거 아님)
  const scheduledAt = new Date();
  scheduledAt.setDate(scheduledAt.getDate() + 3);
  scheduledAt.setHours(15, 0, 0, 0);

  console.log(`예약 시각: ${scheduledAt.toLocaleString()}`);
  console.log("HTML 길이:", html.length, "| 카테고리:", category, "| 썸네일:", thumbnail.path);
  console.log("\n⚡ 실제 uploadScheduledPost 실행 (headful). 화면을 지켜보세요...\n");

  try {
    const result = await uploadScheduledPost({
      title: row.title,
      html,
      tags: (row.tags ?? "").split(",").map((t) => t.trim()).filter(Boolean),
      category,
      thumbnailPath: thumbnail.path,
      imageAlt: thumbnail.candidate?.altText ?? null,
      scheduledAt,
      homeTopic: PUBLISH_HOME_TOPIC,
      onProgress: (label, pct) => console.log(`  [${pct}%] ${label}`),
    });
    console.log("\n✅ 결과:", JSON.stringify(result, null, 2));
    if (result.verifiedInList) {
      console.log("⚠️ 티스토리에 실제로 예약이 걸렸습니다 — 관리자에서 확인/삭제하세요.");
    }
  } catch (e) {
    console.error("\n❌ 실패:", e instanceof Error ? e.message : String(e));
  } finally {
    conn.close();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
