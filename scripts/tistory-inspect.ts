// 티스토리 신규 글 에디터의 실제 DOM 구조를 덤프해서 셀렉터를 확인하는 디버그 스크립트.
//   npm run tistory:inspect
// 저장된 세션으로 에디터를 열고, 제목/본문/카테고리/태그/발행 관련 후보 요소를 출력한다.
// 결과를 보고 src/lib/tistory-publish.ts의 SELECTORS를 조정한다.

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
  // 모드 전환 등 native confirm 자동 수락
  page.on("dialog", (d) => d.accept().catch(() => {}));

  const url = `${BLOG_URL}/manage/newpost/`;
  console.log(`\n에디터 열기: ${url}`);
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);

  // 본문 이미지 업로드 진단용: data 디렉토리에서 썸네일 파일 하나 찾기
  function findSampleImage(): string | null {
    const thumbsDir = path.join(DATA_DIR, "thumbnails");
    if (!fs.existsSync(thumbsDir)) return null;
    for (const sub of fs.readdirSync(thumbsDir)) {
      const dir = path.join(thumbsDir, sub);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const f of fs.readdirSync(dir)) {
        if (f.endsWith(".jpg")) return path.join(dir, f);
      }
    }
    return null;
  }

  console.log("현재 URL:", page.url());
  if (/auth\/login|accounts\.kakao/.test(page.url())) {
    console.error("⚠️ 로그인 페이지로 리다이렉트됨 — 세션 만료. npm run tistory:login 다시 실행.");
    await page.waitForTimeout(2000);
    await browser.close();
    return;
  }

  // 페이지 안의 주요 후보 요소를 전부 덤프.
  // ⚠️ tsx(esbuild)가 evaluate 콜백 내부 함수에 __name 헬퍼를 주입해 깨지므로
  //    브라우저 실행 코드는 '문자열'로 넘겨 변환을 회피한다.
  const BROWSER_CODE = `(() => {
    function describe(el) {
      var tag = el.tagName.toLowerCase();
      var id = el.id ? "#" + el.id : "";
      var cls = (typeof el.className === "string" && el.className)
        ? "." + el.className.trim().split(/\\s+/).slice(0, 4).join(".")
        : "";
      var name = el.getAttribute("name");
      var type = el.getAttribute("type");
      var ph = el.getAttribute("placeholder");
      var txt = (el.textContent || "").trim().slice(0, 25);
      var extra = [
        name ? "name=" + name : "",
        type ? "type=" + type : "",
        ph ? "ph=" + ph : "",
        txt ? '"' + txt + '"' : ""
      ].filter(Boolean).join(" ");
      return (tag + id + cls + " " + extra).trim();
    }
    function frameDump(doc) {
      var out = {};
      out["textarea/input"] = Array.prototype.slice.call(doc.querySelectorAll("textarea, input")).map(describe);
      out["buttons"] = Array.prototype.slice.call(doc.querySelectorAll("button, a[role=button]")).map(describe).filter(function (s) { return s.length > 0; }).slice(0, 80);
      out["iframes"] = Array.prototype.slice.call(doc.querySelectorAll("iframe")).map(describe);
      out["[id*=editor/mode/publish/category/tag/title]"] = Array.prototype.slice.call(doc.querySelectorAll("[id*=editor],[id*=mode],[id*=publish],[id*=category],[id*=tag],[id*=Editor],[id*=title]")).map(describe).slice(0, 80);
      out["CodeMirror present?"] = [String(!!doc.querySelector(".CodeMirror"))];
      out["contenteditable"] = Array.prototype.slice.call(doc.querySelectorAll("[contenteditable=true]")).map(describe);
      return out;
    }
    var result = { __MAIN__: frameDump(document) };
    var iframes = document.querySelectorAll("iframe");
    for (var i = 0; i < iframes.length; i++) {
      try {
        var idoc = iframes[i].contentDocument;
        if (idoc) result["__IFRAME[" + i + "] " + (iframes[i].id || iframes[i].src || "") + "__"] = frameDump(idoc);
      } catch (e) {
        result["__IFRAME[" + i + "]__"] = ["(cross-origin, 접근 불가)"];
      }
    }
    return result;
  })()`;

  const dump = (await page.evaluate(BROWSER_CODE)) as Record<
    string,
    Record<string, string[]> | string[]
  >;

  for (const [frame, sections] of Object.entries(dump)) {
    console.log(`\n############ ${frame} ############`);
    if (Array.isArray(sections)) {
      for (const l of sections) console.log("  " + l);
      continue;
    }
    for (const [section, lines] of Object.entries(sections)) {
      console.log(`\n===== ${section} (${lines.length}) =====`);
      for (const l of lines) console.log("  " + l);
    }
  }

  // ── 동적 레이어 덤프: 클릭해야 나타나는 카테고리 드롭다운 / 발행 레이어 ──
  // 브라우저 컨텍스트에서 특정 셀렉터 하위의 요소를 덤프하는 헬퍼(문자열).
  const dumpUnder = (rootSel: string) => `(() => {
    function describe(el) {
      var tag = el.tagName.toLowerCase();
      var id = el.id ? "#" + el.id : "";
      var cls = (typeof el.className === "string" && el.className)
        ? "." + el.className.trim().split(/\\s+/).slice(0, 4).join(".") : "";
      var name = el.getAttribute("name"); var type = el.getAttribute("type");
      var val = el.getAttribute("value"); var txt = (el.textContent || "").trim().slice(0, 30);
      var extra = [name?"name="+name:"", type?"type="+type:"", val?"value="+val:"", txt?'"'+txt+'"':""].filter(Boolean).join(" ");
      return (tag + id + cls + " " + extra).trim();
    }
    var root = document.querySelector(${JSON.stringify(rootSel)});
    if (!root) return ["(root 못 찾음: ${rootSel})"];
    return Array.prototype.slice.call(root.querySelectorAll("*"))
      .filter(function (el) {
        var t = el.tagName.toLowerCase();
        return t === "button" || t === "a" || t === "input" || t === "label" || t === "li" || (el.id && /publish|reserv|category|date|time|open|close/i.test(el.id));
      })
      .map(describe).filter(function (s) { return s.length > 1; }).slice(0, 80);
  })()`;

  try {
    console.log(`\n\n############ 카테고리 드롭다운 (클릭 후) ############`);
    await page.locator("#category-btn").click({ timeout: 5000 });
    await page.waitForTimeout(1200);
    const cat = (await page.evaluate(dumpUnder("#editorContainer, body"))) as string[];
    for (const l of cat.filter((s) => /categor/i.test(s))) console.log("  " + l);
    // 드롭다운 닫기
    await page.keyboard.press("Escape").catch(() => {});
  } catch (e) {
    console.log("  카테고리 드롭다운 열기 실패:", (e as Error).message);
  }

  try {
    console.log(`\n############ 발행 레이어 (제목 입력 후 "완료" 클릭) ############`);
    // 빈 글이면 발행 레이어가 안 열리므로 제목을 먼저 채운다.
    await page.locator("#post-title-inp").fill("자동화 검사용 임시 제목").catch(() => {});
    await page.waitForTimeout(500);
    await page.locator("#publish-layer-btn").click({ timeout: 5000 });
    await page.waitForTimeout(1800);
    // 발행 레이어로 추정되는 컨테이너들을 통째로 덤프 (필터 없이).
    const layerDump = (await page.evaluate(`(() => {
      function describe(el) {
        var tag = el.tagName.toLowerCase();
        var id = el.id ? "#" + el.id : "";
        var cls = (typeof el.className === "string" && el.className)
          ? "." + el.className.trim().split(/\\s+/).slice(0, 5).join(".") : "";
        var name = el.getAttribute("name"); var type = el.getAttribute("type");
        var val = el.getAttribute("value"); var forA = el.getAttribute("for");
        var txt = (el.textContent || "").trim().slice(0, 35);
        var extra = [name?"name="+name:"", type?"type="+type:"", val?"value="+val:"", forA?"for="+forA:"", txt?'"'+txt+'"':""].filter(Boolean).join(" ");
        return (tag + id + cls + " " + extra).trim();
      }
      // 발행 관련 레이어 후보를 폭넓게 탐색
      var layers = document.querySelectorAll("[id*=publish],[id*=layer_publish],[class*=publish],[id*=open-publish],.editor_layer,.layer_post,.publish-layer,#publish-layer");
      var out = [];
      var seen = new Set();
      for (var i = 0; i < layers.length; i++) {
        var root = layers[i];
        // 화면에 보이는 레이어만
        var r = root.getBoundingClientRect ? root.getBoundingClientRect() : {width:1,height:1};
        if (r.width === 0 && r.height === 0) continue;
        out.push("---- ROOT: " + describe(root) + " ----");
        var els = root.querySelectorAll("button, a, input, label, select, li, span[class*=date], span[class*=time], em, strong");
        for (var j = 0; j < els.length; j++) {
          var d = describe(els[j]);
          if (d.length > 1 && !seen.has(d)) { seen.add(d); out.push("  " + d); }
        }
      }
      return out.length ? out : ["(발행 레이어로 보이는 컨테이너를 못 찾음)"];
    })()`)) as string[];
    for (const l of layerDump) console.log(l);

    // ── 홈주제 진단 ──────────────────────────────────────────
    // 발행 레이어의 label/필드를 라벨 텍스트와 함께 자세히 덤프 → '홈주제' 필드 식별
    console.log(`\n############ 홈주제 필드 진단 ############`);
    const homeTopic = (await page.evaluate(`(() => {
      function describe(el) {
        var tag = el.tagName.toLowerCase();
        var id = el.id ? "#" + el.id : "";
        var cls = (typeof el.className === "string" && el.className)
          ? "." + el.className.trim().split(/\\s+/).slice(0, 4).join(".") : "";
        var txt = (el.textContent || "").trim().slice(0, 30);
        return (tag + id + cls + (txt ? ' "' + txt + '"' : "")).trim();
      }
      var layer = document.querySelector(".editor_layer");
      if (!layer) return ["(레이어 못 찾음)"];
      var out = [];
      // 폼 필드 행(라벨 + 컨트롤) 단위로 출력
      var rows = layer.querySelectorAll("div, dl, dd, dt, label, fieldset");
      for (var i = 0; i < rows.length; i++) {
        var t = (rows[i].textContent || "").trim();
        if (/홈주제|주제|카테고리|공개|예약|태그|발행/.test(t) && t.length < 60) {
          out.push("ROW: " + describe(rows[i]));
          var ctrls = rows[i].querySelectorAll("button, select, input, a[role=button]");
          for (var j = 0; j < ctrls.length && j < 6; j++) out.push("    └ " + describe(ctrls[j]));
        }
      }
      // select_btn(드롭다운 버튼)들 따로 모으기
      out.push("---- select_btn 목록 ----");
      var btns = layer.querySelectorAll("button.select_btn, button.mce-btn-type1");
      for (var k = 0; k < btns.length; k++) out.push("  " + describe(btns[k]));
      return out;
    })()`)) as string[];
    for (const l of homeTopic) console.log(l);

    // 홈주제(dl#home_subject)의 select_btn을 눌러 드롭다운 옵션 덤프
    console.log(`\n############ 홈주제 드롭다운 (클릭 후) ############`);
    try {
      const homeBtn = page.locator("#home_subject button.select_btn").first();
      await homeBtn.click({ timeout: 4000 });
      await page.waitForTimeout(800);
      const opts = (await page.evaluate(`(() => {
        var items = document.querySelectorAll(".mce-menu-item, [role=menuitem], .mce-floatpanel a, .mce-floatpanel li, [id*=topic] a, [id*=topic] li");
        var out = []; var seen = new Set();
        for (var i = 0; i < items.length; i++) {
          var el = items[i];
          if (el.offsetParent === null) continue;
          var t = (el.textContent || "").trim().slice(0, 25);
          var d = el.tagName.toLowerCase() + (el.id?"#"+el.id:"") + (t?' "'+t+'"':"");
          if (t && !seen.has(d)) { seen.add(d); out.push("  " + d); }
        }
        return out.slice(0, 40);
      })()`)) as string[];
      for (const l of opts) console.log(l);
    } catch (e) {
      console.log("  홈주제 드롭다운 열기 실패:", (e as Error).message);
    }

    // "예약" 버튼을 눌러 날짜/시간 입력 위젯을 노출시킨 뒤 덤프
    console.log(`\n############ 예약 패널 ("예약" 버튼 클릭 후) ############`);
    await page.locator("button.btn_date", { hasText: "예약" }).click({ timeout: 4000 });
    await page.waitForTimeout(1200);
    const resvDump = (await page.evaluate(`(() => {
      function describe(el) {
        var tag = el.tagName.toLowerCase();
        var id = el.id ? "#" + el.id : "";
        var cls = (typeof el.className === "string" && el.className)
          ? "." + el.className.trim().split(/\\s+/).slice(0, 5).join(".") : "";
        var name = el.getAttribute("name"); var type = el.getAttribute("type");
        var val = el.value !== undefined ? el.value : el.getAttribute("value");
        var txt = (el.textContent || "").trim().slice(0, 25);
        var extra = [name?"name="+name:"", type?"type="+type:"", (val!=null&&val!=="")?"value="+val:"", txt?'"'+txt+'"':""].filter(Boolean).join(" ");
        return (tag + id + cls + " " + extra).trim();
      }
      var layer = document.querySelector(".editor_layer, .publish_editor");
      if (!layer) return ["(레이어 못 찾음)"];
      // 예약 영역으로 보이는 곳의 input/select/button 전부
      var els = layer.querySelectorAll("input, select, button.btn_date, .reservation, [class*=date], [class*=time], [id*=date], [id*=time]");
      var out = []; var seen = new Set();
      for (var i = 0; i < els.length; i++) {
        var d = describe(els[i]);
        if (d.length > 1 && !seen.has(d)) { seen.add(d); out.push("  " + d); }
      }
      return out.length ? out : ["(예약 입력 요소 못 찾음)"];
    })()`)) as string[];
    for (const l of resvDump) console.log(l);

    // 날짜(box_date) 클릭 → 달력 팝업 구조 덤프
    console.log(`\n############ 달력 팝업 (box_date 클릭 후) ############`);
    await page.locator(".editor_layer .box_date").first().click({ timeout: 4000 });
    await page.waitForTimeout(900);
    const calDump = (await page.evaluate(`(() => {
      function describe(el) {
        var tag = el.tagName.toLowerCase();
        var id = el.id ? "#" + el.id : "";
        var cls = (typeof el.className === "string" && el.className)
          ? "." + el.className.trim().split(/\\s+/).slice(0, 5).join(".") : "";
        var attrs = "";
        for (var a = 0; a < el.attributes.length; a++) {
          var at = el.attributes[a];
          if (/^data-|^role$|^aria-label$/.test(at.name)) attrs += " " + at.name + "=" + at.value;
        }
        var txt = (el.textContent || "").trim().slice(0, 12);
        return (tag + id + cls + attrs + (txt ? ' "' + txt + '"' : "")).trim();
      }
      // 달력으로 보이는 컨테이너 탐색
      var cal = document.querySelector("[class*=calendar],[class*=datepicker],[class*=date_layer],[class*=layer_date],[id*=calendar],[id*=datepicker]");
      if (!cal) {
        // 전체에서 날짜 셀처럼 생긴 것 일부 덤프
        var cells = document.querySelectorAll("td a, td button, [data-date], [data-day]");
        var out0 = ["(달력 컨테이너 못 찾음 — 날짜 셀 후보:)"];
        for (var k = 0; k < Math.min(cells.length, 15); k++) out0.push("  " + describe(cells[k]));
        return out0;
      }
      var out = ["ROOT: " + describe(cal)];
      var els = cal.querySelectorAll("button, a, td, th, select, [data-date], [data-day], .ui-datepicker-prev, .ui-datepicker-next, [class*=prev], [class*=next], [class*=month], [class*=year]");
      var seen = new Set();
      for (var i = 0; i < els.length; i++) {
        var dsc = describe(els[i]);
        if (dsc.length > 1 && !seen.has(dsc)) { seen.add(dsc); out.push("  " + dsc); }
      }
      return out.slice(0, 80);
    })()`)) as string[];
    for (const l of calDump) console.log(l);
  } catch (e) {
    console.log("  발행 레이어 열기 실패:", (e as Error).message);
  }

  // ── 본문 이미지 업로드 진단 ───────────────────────────────
  // 새 글 페이지를 다시 열고, 에디터의 이미지 업로드로 썸네일을 본문에 넣은 뒤
  // HTML 모드로 전환해 실제 마크업을 출력한다.
  const sample = findSampleImage();
  console.log(`\n############ 본문 이미지 업로드 진단 ############`);
  if (!sample) {
    console.log("  (샘플 이미지 없음 — data/thumbnails 에 jpg가 있어야 함. 진단 스킵)");
  } else {
    console.log("  샘플 이미지:", sample);
    try {
      await page.goto(url, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(2500);
      // 복원 팝업 닫기
      await page.locator("button:has-text('취소'), .btn_cancel").first().click({ timeout: 2000 }).catch(() => {});

      // 에디터 본문 클릭(포커스)
      await page.locator("#editor-tistory_ifr").first().click({ timeout: 3000 }).catch(() => {});

      // 이미지 버튼은 툴바가 여러 벌 중복 → 보이는 .mce-i-image의 부모 버튼을 클릭.
      console.log("  → 이미지 버튼(보이는 것) 클릭...");
      const imgIcons = page.locator("button:has(.mce-i-image), .mce-i-image");
      const icnt = await imgIcons.count();
      let imgClicked = false;
      for (let i = 0; i < icnt; i++) {
        const el = imgIcons.nth(i);
        if (await el.isVisible().catch(() => false)) {
          // 버튼이면 그대로, 아이콘이면 가까운 button 조상 클릭
          const tagName = await el.evaluate((n) => n.tagName.toLowerCase());
          if (tagName === "button") await el.click({ timeout: 3000 });
          else await el.locator("xpath=ancestor-or-self::button[1]").first().click({ timeout: 3000 });
          imgClicked = true;
          console.log(`  이미지 버튼 클릭 성공 (index ${i}, tag ${tagName})`);
          break;
        }
      }
      if (!imgClicked) console.log("  ⚠️ 보이는 이미지 버튼을 못 찾음");
      await page.waitForTimeout(1000);

      // 배너에 뜬 항목 덤프 (사진/파일/슬라이드쇼)
      const banner = (await page.evaluate(`(() => {
        var items = document.querySelectorAll("#attach-image, #attach-file, #attach-slide, [id^=attach-]");
        var out = []; var seen = new Set();
        for (var i = 0; i < items.length; i++) {
          var el = items[i];
          var vis = el.offsetParent !== null;
          var t = (el.textContent||"").trim().slice(0,15);
          var d = el.tagName.toLowerCase()+(el.id?"#"+el.id:"")+" visible="+vis+(t?' "'+t+'"':"");
          if (!seen.has(d)) { seen.add(d); out.push(d); }
        }
        return out.slice(0,20);
      })()`)) as string[];
      console.log("  배너 attach-* 항목:");
      for (const l of banner) console.log("    " + l);

      console.log("  → '#attach-image'(사진) 클릭 + filechooser 대기...");
      // 보이는 #attach-image 선택
      const attachImg = page.locator("#attach-image");
      const aCnt = await attachImg.count();
      let attachTarget = attachImg.first();
      for (let i = 0; i < aCnt; i++) {
        if (await attachImg.nth(i).isVisible().catch(() => false)) {
          attachTarget = attachImg.nth(i);
          break;
        }
      }
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 5000 }).catch(() => null),
        attachTarget.click({ timeout: 4000 }).catch(() => {}),
      ]);

      if (chooser) {
        console.log("  filechooser 떴음 → 파일 주입");
        await chooser.setFiles(sample);
      } else {
        console.log("  ⚠️ filechooser 안 뜸 — 동적 file input 재탐색");
        const fi = page.locator("input[type='file']");
        const c2 = await fi.count();
        console.log(`  재탐색 file input 개수: ${c2}`);
        if (c2 > 0) await fi.first().setInputFiles(sample).catch((e) => console.log("   setInputFiles 실패:", (e as Error).message));
      }
      await page.waitForTimeout(6000); // CDN 업로드 대기

      // HTML 모드로 전환해 본문 마크업 확인
      await page.locator("#editor-mode-layer-btn-open").click({ timeout: 4000 }).catch(() => {});
      await page.waitForTimeout(600);
      // 보이는 HTML 항목 클릭
      const htmlItems = page.locator("#editor-mode-html-tistory, .mce-menu-item:has-text('HTML')");
      const hc = await htmlItems.count();
      for (let i = 0; i < hc; i++) {
        if (await htmlItems.nth(i).isVisible().catch(() => false)) {
          await htmlItems.nth(i).click({ timeout: 3000 });
          break;
        }
      }
      await page.waitForTimeout(1500);

      const bodyHtml = await page.evaluate(`(() => {
        var cmEl = document.querySelector(".CodeMirror");
        if (cmEl && cmEl.CodeMirror) return cmEl.CodeMirror.getValue();
        var ta = document.querySelector("#editor-tistory");
        return ta ? ta.value : "(본문 못 읽음)";
      })()`);
      console.log("  --- 업로드 후 본문 HTML (이미지 마크업 확인) ---");
      console.log(String(bodyHtml).slice(0, 1500));
      console.log("  --- 끝 ---");
    } catch (e) {
      console.log("  이미지 업로드 진단 실패:", (e as Error).message);
    }
  }

  console.log("\n에디터를 직접 둘러보세요. 끝나면 이 창을 닫거나 Ctrl+C.");
  // 60초 동안 창 유지 (수동 관찰용)
  await page.waitForTimeout(60000);
  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
