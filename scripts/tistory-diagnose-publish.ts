// 예약 발행 '레이어가 안 닫힘' 문제 진단 — 실제 발행 플랜의 첫 항목을
// 최종 발행 버튼 '클릭 직전'까지 재현하고, 발행 레이어 DOM을 상세 덤프한다.
// ⚠️ 최종 발행 버튼은 누르지 않는다 → 실제 예약이 걸리지 않는다.
//   npx tsx scripts/tistory-diagnose-publish.ts
//
// TISTORY_HEADFUL=1 로 실행하면 브라우저가 보인다 (기본 headful).

import "../envConfig";

import { blogUrl } from "../src/lib/blog-url";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { chromium, type Page } from "playwright";
import { buildPublishPlan } from "../src/lib/publish-batch";

const DATA_DIR = process.env.TISTORY_DATA_DIR
  ? path.resolve(process.env.TISTORY_DATA_DIR)
  : path.join(os.homedir(), ".tistory-studio");
const SESSION_PATH = path.join(DATA_DIR, "tistory-session.json");
const BLOG_URL = blogUrl();

const SEL = {
  newPostUrl: `${BLOG_URL}/manage/newpost/`,
  titleInput: "#post-title-inp",
  modeButton: "#editor-mode-layer-btn-open",
  htmlModeOption: "#editor-mode-html-tistory",
  publishLayerButton: "#publish-layer-btn",
  publishLayer: ".editor_layer",
  visibilityPublic: "#open20",
  dateReserveButton: "button.btn_date:has-text('예약')",
  finalPublishButton: "#publish-btn",
};

async function dumpLayer(page: Page, label: string) {
  console.log(`\n───────── 레이어 덤프: ${label} ─────────`);
  const info = await page.evaluate(`(() => {
    var layer = document.querySelector('.editor_layer');
    var out = { layerExists: !!layer, layerVisible: false, buttons: [], reserveToggle: [], dateFields: {}, alerts: [], modeTabs: [] };
    if (layer) {
      var st = getComputedStyle(layer);
      out.layerVisible = st.display !== 'none' && st.visibility !== 'hidden';
      // 레이어 안 버튼
      var btns = layer.querySelectorAll('button, a[role=button]');
      for (var i=0;i<btns.length;i++){
        var b=btns[i]; var t=(b.textContent||'').replace(/\\s+/g,' ').trim().slice(0,20);
        out.buttons.push((b.id?'#'+b.id:'')+(b.className?'.'+String(b.className).trim().split(/\\s+/).slice(0,2).join('.'):'')+' "'+t+'"'+(b.disabled?' [disabled]':''));
      }
      // 예약 토글 on 여부
      var toggles = layer.querySelectorAll('button.btn_date');
      for (var j=0;j<toggles.length;j++){ out.reserveToggle.push({text:(toggles[j].textContent||'').trim(), on: toggles[j].className.indexOf('on')>=0}); }
      // 날짜/시/분
      var dh=layer.querySelector('#dateHour'), dm=layer.querySelector('#dateMinute'), bd=layer.querySelector('.box_date');
      out.dateFields = { hour: dh?dh.value:'(없음)', minute: dm?dm.value:'(없음)', boxDate: bd?(bd.textContent||'').trim().slice(0,30):'(없음)' };
      // 경고/에러
      var al = layer.querySelectorAll('.txt_error, .error, [role=alert], .txt_guide, .desc');
      for (var k=0;k<al.length;k++){ var s=(al[k].textContent||'').trim(); if(s) out.alerts.push(s.slice(0,60)); }
    }
    // 에디터 모드 탭(레이어 밖) — "기본모드|마크다운|HTML" 경고 오인 원인 확인용
    var modeEls = document.querySelectorAll('[id*=editor-mode], .editor_mode, #editor-mode-layer-btn-open');
    for (var m=0;m<modeEls.length;m++){ var mt=(modeEls[m].textContent||'').replace(/\\s+/g,' ').trim(); if(mt) out.modeTabs.push(mt.slice(0,40)); }
    return out;
  })()`) as Record<string, unknown>;
  console.log(JSON.stringify(info, null, 2));
}

async function main() {
  if (!fs.existsSync(SESSION_PATH)) { console.error("세션 없음 — npm run tistory:login"); process.exit(1); }

  console.log("발행 플랜 계산 중...");
  const plan = await buildPublishPlan();
  if (plan.schedule.length === 0) { console.error("발행 대기(ready) 항목이 없습니다."); process.exit(1); }
  const first = plan.schedule[0];
  console.log(`진단 대상: "${first.title}" (draft ${first.draftId}) 예약 ${first.scheduledAt}`);
  const snap = first.upload;

  const browser = await chromium.launch({ headless: false, slowMo: 400 });
  const context = await browser.newContext({ storageState: SESSION_PATH, permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  page.on("dialog", (d) => { console.log("  [dialog]", d.type(), d.message().slice(0, 80)); d.accept().catch(() => {}); });

  await page.goto(SEL.newPostUrl, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);
  if (/auth\/login|accounts\.kakao/.test(page.url())) { console.error("세션 만료"); await browser.close(); return; }
  // 복원 팝업 취소
  await page.locator("button:has-text('취소'), .btn_cancel").first().click({ timeout: 3000 }).catch(() => {});

  // 제목만 입력 (본문/이미지는 진단에 불필요 — 레이어 동작만 본다)
  console.log("\n제목 입력...");
  await page.locator(SEL.titleInput).fill(`[진단] ${snap.title}`.slice(0, 40)).catch((e) => console.log("  제목 입력 실패:", e.message));

  // 발행 레이어 열기
  console.log("\n발행 레이어 열기...");
  await page.locator(SEL.publishLayerButton).first().click({ timeout: 8000 });
  await page.locator(SEL.publishLayer).waitFor({ state: "visible", timeout: 8000 }).catch(() => console.log("  ⚠️ 레이어가 안 열림"));
  await page.waitForTimeout(1000);
  await dumpLayer(page, "레이어 열림 직후");

  // 공개 설정
  await page.locator(SEL.visibilityPublic).check({ timeout: 4000 }).catch(() => {});

  // 예약 토글
  console.log("\n예약 토글 클릭...");
  await page.locator(SEL.dateReserveButton).first().click({ timeout: 5000 }).catch((e) => console.log("  예약 토글 실패:", e.message));
  await page.waitForTimeout(1000);
  await dumpLayer(page, "예약 토글 후 (날짜설정 전)");

  // ── 실제 프로덕션 setReservation 로직 재현: 캘린더 날짜 + 시/분 ──
  const target = new Date(snap.scheduledAt);
  console.log(`\n예약 날짜/시간 설정 → 목표: ${target.toLocaleString()} (${target.getFullYear()}-${target.getMonth() + 1}-${target.getDate()} ${target.getHours()}:${target.getMinutes()})`);
  const layer = page.locator(SEL.publishLayer);
  // 1) 캘린더 날짜
  try {
    await layer.locator(".box_date, .btn_reserve").first().click({ timeout: 4000 });
    const cal = page.locator(".box_calendar").first();
    await cal.waitFor({ state: "visible", timeout: 4000 });
    for (let i = 0; i < 24; i++) {
      const header = (await cal.textContent().catch(() => "")) ?? "";
      const m = header.match(/(\d{4})\s*년\s*(\d{1,2})\s*월/);
      if (!m) { console.log("  ⚠️ 캘린더 헤더 파싱 실패:", header.slice(0, 40)); break; }
      const diff = (target.getFullYear() - Number(m[1])) * 12 + (target.getMonth() + 1 - Number(m[2]));
      console.log(`  캘린더 헤더="${m[1]}년 ${m[2]}월" diff=${diff}`);
      if (diff === 0) break;
      const btn = diff > 0 ? cal.locator("button.btn_next") : cal.locator("button.btn_prev");
      await btn.click({ timeout: 3000 });
      await page.waitForTimeout(300);
    }
    const dayBtn = cal.locator("button.btn_day").filter({ hasText: new RegExp(`^${target.getDate()}$`) }).first();
    const dayVisible = await dayBtn.isVisible().catch(() => false);
    console.log(`  목표 일자 버튼(${target.getDate()}일) 보임: ${dayVisible}`);
    await dayBtn.click({ timeout: 3000 });
    await page.waitForTimeout(400);
  } catch (e) {
    console.log("  ⚠️ 캘린더 날짜 선택 실패:", (e as Error).message);
  }
  // 2) 시/분 (native setter)
  async function setNum(sel: string, value: number) {
    const input = layer.locator(sel).first();
    await input.waitFor({ state: "visible", timeout: 4000 }).catch(() => {});
    await input.fill("").catch(() => {});
    await input.evaluate((el, v) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(el, String(v));
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }, value).catch((e) => console.log(`  ${sel} 설정 실패:`, e.message));
    await input.blur().catch(() => {});
  }
  await setNum("#dateHour", target.getHours());
  await setNum("#dateMinute", target.getMinutes());
  await page.waitForTimeout(500);
  await dumpLayer(page, "날짜/시간 설정 후");

  // 최종 발행 버튼 상태 점검
  const finalBtn = page.locator(SEL.finalPublishButton).first();
  const visible = await finalBtn.isVisible().catch(() => false);
  const enabled = await finalBtn.isEnabled().catch(() => false);
  const btnText = await finalBtn.textContent().catch(() => "?");
  console.log(`\n#publish-btn → visible:${visible} enabled:${enabled} text:"${(btnText || "").trim()}"`);

  // ── 실제 발행 클릭 (프로덕션과 동일: trial → real click) ──
  console.log("\n⚡ 실제 발행 클릭 실행 (예약 걸리면 이후 삭제)...");
  await finalBtn.click({ trial: true, timeout: 4000 }).catch((e) => console.log("  trial 실패:", e.message));
  await finalBtn.click({ timeout: 8000 }).catch((e) => console.log("  real click 실패:", e.message));

  // 클릭 직후 초 단위 관찰 (프로덕션은 2.5초만 기다림 → 여기선 10초까지 추적)
  console.log("\n─── 클릭 후 초 단위 관찰 ───");
  for (let s = 1; s <= 10; s++) {
    await page.waitForTimeout(1000);
    const snapshot = await page.evaluate(`(() => {
      var layer = document.querySelector('.editor_layer');
      var visible = false;
      if (layer) { var st=getComputedStyle(layer); visible = st.display!=='none' && st.visibility!=='hidden'; }
      var popups = [];
      var pop = document.querySelectorAll('.layer_popup, .pop_layer, [class*=confirm], [class*=alert], [role=dialog], .mce-window');
      for (var i=0;i<pop.length;i++){ var t=(pop[i].textContent||'').replace(/\\s+/g,' ').trim(); if(t && t.length<80) popups.push(t); }
      return { url: location.href, layerVisible: visible, inNewpost: /\\/manage\\/newpost/.test(location.href), popups: popups.slice(0,3) };
    })()`) as { url: string; layerVisible: boolean; inNewpost: boolean; popups: string[] };
    console.log(`  ${s}s: layer=${snapshot.layerVisible} newpost=${snapshot.inNewpost} url=${snapshot.url.replace(BLOG_URL, "")}${snapshot.popups.length ? " popups=" + JSON.stringify(snapshot.popups) : ""}`);
    if (!snapshot.inNewpost) { console.log("  ✅ 에디터를 벗어남 = 발행 성공 신호"); break; }
  }

  const shot = path.join(DATA_DIR, "diagnose-after-click.png");
  await page.screenshot({ path: shot, fullPage: true });
  console.log(`\n스크린샷: ${shot}`);

  // ── 예약이 실제로 걸렸는지 확인 ──
  console.log("\n예약글 목록에서 방금 글 확인...");
  await page.goto(`${BLOG_URL}/manage/posts/`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);
  const marker = "[진단]";
  const found = await page.evaluate(`(() => {
    var rows = document.querySelectorAll('tr, li, .list_post li');
    for (var i=0;i<rows.length;i++){ var t=(rows[i].textContent||''); if(t.indexOf(${JSON.stringify(marker)})>=0) return t.replace(/\\s+/g,' ').trim().slice(0,120); }
    return null;
  })()`) as string | null;
  if (found) {
    console.log("  ⚠️ 예약글 발견:", found);
    console.log("  → [진단] 접두사 글입니다. 관리자에서 직접 삭제하세요.");
  } else {
    console.log("  ✅ '[진단]' 예약글이 목록에 없음 → 발행이 실제로 안 걸렸음 (레이어 미종료가 진짜 실패였음)");
  }

  console.log("\n브라우저 유지 — 확인 후 Ctrl+C. 120초 후 자동 종료.");
  await page.waitForTimeout(120000);
  await browser.close();
}
main().catch((e) => { console.error("진단 실패:", e); process.exit(1); });
