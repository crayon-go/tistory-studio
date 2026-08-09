// 티스토리 관리자 예약글 목록을 열어 앱의 uncertain/cancelled 항목이
// 실제로 예약돼 있는지 대조한다.
//   npx tsx scripts/tistory-verify-scheduled.ts

import "../envConfig";

import { blogUrl } from "../src/lib/blog-url";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { chromium } from "playwright";

const DATA_DIR = process.env.TISTORY_DATA_DIR
  ? path.resolve(process.env.TISTORY_DATA_DIR)
  : path.join(os.homedir(), ".tistory-studio");
const SESSION_PATH = path.join(DATA_DIR, "tistory-session.json");
const BLOG_URL = blogUrl();

async function main() {
  if (!fs.existsSync(SESSION_PATH)) {
    console.error(`세션 없음: ${SESSION_PATH} — 먼저 npm run tistory:login`);
    process.exit(1);
  }
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({ storageState: SESSION_PATH });
  const page = await context.newPage();
  page.on("dialog", (d) => d.accept().catch(() => {}));

  // 예약글 목록 (category=예약 필터가 있으면 그걸로, 없으면 전체 글 목록에서 '예약' 표시 스캔)
  const urls = [
    `${BLOG_URL}/manage/posts/?type=post&category=&searchType=&keyword=&page=1`,
    `${BLOG_URL}/manage/posts/`,
  ];
  let loaded = false;
  for (const url of urls) {
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20000 });
      await page.waitForTimeout(3000);
      if (!/auth\/login|accounts\.kakao/.test(page.url())) { loaded = true; break; }
    } catch { /* try next */ }
  }
  if (!loaded || /auth\/login|accounts\.kakao/.test(page.url())) {
    console.error("⚠️ 세션 만료 — npm run tistory:login 다시 실행."); await browser.close(); return;
  }
  console.log("목록 URL:", page.url());

  // 목록에서 '예약' 표시가 있는 글의 제목/시각을 모두 수집
  const scheduled = await page.evaluate(`(() => {
    var out = [];
    var rows = document.querySelectorAll('tr, li, .list_post li, .post_item, article');
    for (var i=0;i<rows.length;i++){
      var text = (rows[i].textContent||'').replace(/\\s+/g,' ').trim();
      if (!text || text.length<4) continue;
      if (/예약|발행\\s*예정/.test(text)) {
        // 너무 큰 컨테이너(전체 목록) 제외: 3000자 넘으면 skip
        if (text.length>400) continue;
        out.push(text.slice(0,200));
      }
    }
    // 중복 제거
    var seen={}; return out.filter(function(t){ if(seen[t])return false; seen[t]=1; return true; });
  })()`) as string[];

  console.log(`\n=== 티스토리에서 '예약' 표시된 항목 (${scheduled.length}개) ===`);
  for (const s of scheduled) console.log("  •", s);

  // 대조 대상 제목 (uncertain / cancelled)
  const targets = [
    "내 문서로 RAG 챗봇 만들기",   // 55 uncertain
    "YOLO 학습 오류",              // 51 cancelled(수동확인 미등록), 56 cancelled
    "AI 발명자 특허",              // 57 cancelled
    "ROS2 입문",                   // 58 cancelled
  ];
  const norm = (s: string) => s.toLowerCase().replace(/[^0-9a-z가-힣]/g, "");
  const haystack = scheduled.map(norm).join(" || ");
  console.log(`\n=== 앱 uncertain/cancelled 항목이 티스토리에 예약됐는지 ===`);
  for (const t of targets) {
    const found = haystack.includes(norm(t));
    console.log(`  ${found ? "✅ 예약 있음" : "❌ 없음    "}  ${t}`);
  }

  const shot = path.join(DATA_DIR, "scheduled-list.png");
  await page.screenshot({ path: shot, fullPage: true });
  console.log(`\n스크린샷: ${shot}`);
  console.log("\n브라우저 유지 중 — 직접 확인 후 Ctrl+C.");
  await page.waitForTimeout(90000);
  await browser.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
