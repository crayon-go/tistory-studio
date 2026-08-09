// 자동화(봇) 티를 줄이기 위한 공용 브라우저 설정.
// 발행(tistory-publish)과 자동 로그인(tistory-auto-login)이 공유한다.
//
// ⚠️ 한계: 100% 우회는 불가능하다(카카오는 디바이스 지문·행동·IP 평판까지 본다).
//    이 설정은 캡차 트리거 '확률을 낮추는' 것이 목적이다. 캡차가 뜨면 여전히
//    사람이 풀어야 하므로, 호출부는 캡차 감지(detectCaptcha)도 함께 써야 한다.

import type { Browser, BrowserContext, LaunchOptions, Page } from "playwright";
import { chromium } from "playwright";

// 실제 크롬(맥)과 유사한 UA. 버전은 주기적으로 올려주는 게 좋다.
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

// navigator.webdriver 등 자동화 시그널을 지우는 init 스크립트.
// 페이지 스크립트가 실행되기 '전에' 주입돼야 효과가 있다(addInitScript).
//
// 이전 버전은 plugins를 [1,2,3,4,5] 같은 이름 없는 더미로, chrome을
// { runtime: {} }뿐인 빈 객체로 채웠다. 헤드리스 크롬은 실제로 PDF 뷰어
// 플러그인 5종과 chrome.loadTimes/csi/app이 통째로 빠져 있어(headful은
// 있음) 이 더미가 오히려 "headless 흉내"에 가까운 신호가 됐다. 실측으로
// headful의 navigator.plugins/mimeTypes/chrome.app 구조를 그대로 재현한다.
const STEALTH_INIT = `(() => {
  // webdriver 플래그 제거
  Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  Object.defineProperty(navigator, 'languages', { get: () => ['ko-KR', 'ko', 'en-US', 'en'] });

  // navigator.plugins/mimeTypes — 실제 Chrome의 PDF 뷰어 플러그인 5종을
  // 진짜 Plugin/MimeType 프로토타입 체인으로 재현(instanceof·toString까지 일치).
  function makeMimeType(type, description, suffixes, pluginRef) {
    const m = Object.create(MimeType.prototype);
    Object.defineProperties(m, {
      type: { value: type, enumerable: true },
      description: { value: description, enumerable: true },
      suffixes: { value: suffixes, enumerable: true },
      enabledPlugin: { value: pluginRef, enumerable: true },
    });
    return m;
  }
  function makePlugin(name, filename, description, mimeDefs) {
    const p = Object.create(Plugin.prototype);
    const mimes = mimeDefs.map((d) => makeMimeType(d.type, d.description, d.suffixes, p));
    mimes.forEach((m, i) => { p[i] = m; p[m.type] = m; });
    Object.defineProperties(p, {
      name: { value: name, enumerable: true },
      filename: { value: filename, enumerable: true },
      description: { value: description, enumerable: true },
      length: { value: mimes.length, enumerable: true },
      item: { value: (i) => mimes[i] || null },
      namedItem: { value: (n) => mimes.find((m) => m.type === n) || null },
    });
    return p;
  }
  const pdfMime = [{ type: 'application/pdf', description: 'Portable Document Format', suffixes: 'pdf' }];
  const pluginDefs = [
    makePlugin('PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format', pdfMime),
    makePlugin('Chrome PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format', pdfMime),
    makePlugin('Chromium PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format', pdfMime),
    makePlugin('Microsoft Edge PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format', pdfMime),
    makePlugin('WebKit built-in PDF', 'internal-pdf-viewer', 'Portable Document Format', pdfMime),
  ];
  const pluginArray = Object.create(PluginArray.prototype);
  pluginDefs.forEach((p, i) => { pluginArray[i] = p; pluginArray[p.name] = p; });
  Object.defineProperties(pluginArray, {
    length: { value: pluginDefs.length, enumerable: true },
    item: { value: (i) => pluginDefs[i] || null },
    namedItem: { value: (n) => pluginDefs.find((p) => p.name === n) || null },
    refresh: { value: () => {} },
  });
  Object.defineProperty(navigator, 'plugins', { get: () => pluginArray, configurable: true });

  const mimeArray = Object.create(MimeTypeArray.prototype);
  const allMimes = pluginDefs.map((p) => p[0]);
  allMimes.forEach((m, i) => { mimeArray[i] = m; mimeArray[m.type] = m; });
  Object.defineProperties(mimeArray, {
    length: { value: allMimes.length, enumerable: true },
    item: { value: (i) => allMimes[i] || null },
    namedItem: { value: (n) => allMimes.find((m) => m.type === n) || null },
  });
  Object.defineProperty(navigator, 'mimeTypes', { get: () => mimeArray, configurable: true });
  Object.defineProperty(navigator, 'pdfViewerEnabled', { get: () => true, configurable: true });

  // chrome 런타임 객체 흉내 — headful Chrome에는 loadTimes/csi/app이 있다.
  const start = performance.timeOrigin / 1000;
  window.chrome = window.chrome || {};
  window.chrome.runtime = window.chrome.runtime || {};
  window.chrome.loadTimes = window.chrome.loadTimes || function () {
    return {
      requestTime: start,
      startLoadTime: start,
      commitLoadTime: start,
      finishDocumentLoadTime: start,
      finishLoadTime: start,
      firstPaintTime: start,
      firstPaintAfterLoadTime: 0,
      navigationType: 'Other',
      wasFetchedViaSpdy: false,
      wasNpnNegotiated: false,
      npnNegotiatedProtocol: '',
      wasAlternateProtocolAvailable: false,
      connectionInfo: 'h2',
    };
  };
  window.chrome.csi = window.chrome.csi || function () {
    return { startE: Date.now(), onloadT: Date.now(), pageT: performance.now(), tran: 15 };
  };
  window.chrome.app = window.chrome.app || {
    isInstalled: false,
    InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
    RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
    getDetails: function () { return null; },
    getIsInstalled: function () { return false; },
    installState: function () { return 'not_installed'; },
    runningState: function () { return 'cannot_run'; },
  };

  // 권한 쿼리: headless에서 notifications가 denied로 고정돼 티가 나는 것 완화
  try {
    const orig = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = (p) =>
      p && p.name === 'notifications'
        ? Promise.resolve({ state: Notification.permission })
        : orig(p);
  } catch (e) {}
})();`;

export function stealthLaunchOptions(headless: boolean, slowMo = 0): LaunchOptions {
  return {
    headless,
    slowMo,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-default-browser-check",
      "--no-first-run",
      "--disable-features=IsolateOrigins,site-per-process",
      // headless는 기본적으로 WebGL을 SwiftShader(소프트웨어 렌더링)로 돌려
      // "SwiftShader Device" 렌더러 문자열이 그대로 드러난다. 이는 잘 알려진
      // 헤드리스 자동화 지문이라 캡차 트리거를 높인다. 실제 GPU(Metal)를 쓰게
      // 강제해 headful과 동일한 렌더러 문자열이 나오게 한다.
      "--use-gl=angle",
      "--use-angle=metal",
    ],
  };
}

export interface StealthContextOptions {
  storageState?: string;
}

// Client Hints 브랜드 목록(Sec-CH-UA* 요청 헤더). headless는 여기에
// "HeadlessChrome"을 그대로 실어 보내 UA 문자열 위장과 무관하게 서버가
// 헤드리스임을 바로 알 수 있다(카카오 캡차가 헤드리스에서만 뜨는 원인).
// UA override는 JS의 navigator.userAgent만 바꿀 뿐 이 헤더는 안 건드리므로
// CDP Network.setUserAgentOverride로 userAgentMetadata까지 함께 덮어써야 한다.
const UA_METADATA = {
  brands: [
    { brand: "Not/A)Brand", version: "99" },
    { brand: "Chromium", version: "140" },
    { brand: "Google Chrome", version: "140" },
  ],
  fullVersionList: [
    { brand: "Not/A)Brand", version: "99.0.0.0" },
    { brand: "Chromium", version: "140.0.0.0" },
    { brand: "Google Chrome", version: "140.0.0.0" },
  ],
  platform: "macOS",
  platformVersion: "14.0.0",
  architecture: "arm",
  model: "",
  mobile: false,
  bitness: "64",
  wow64: false,
};

async function applyHeadlessUaOverride(context: BrowserContext, page: Page) {
  const client = await context.newCDPSession(page);
  await client.send("Network.setUserAgentOverride", {
    userAgent: USER_AGENT,
    userAgentMetadata: UA_METADATA,
  });
}

// stealth 옵션이 적용된 브라우저 + 컨텍스트를 만든다.
// initScript는 컨텍스트 단위로 주입돼 이후 모든 페이지에 적용된다.
export async function launchStealth(
  opts: { headless: boolean; slowMo?: number; storageState?: string }
): Promise<{ browser: Browser; context: BrowserContext }> {
  const browser = await chromium.launch(stealthLaunchOptions(opts.headless, opts.slowMo ?? 0));
  const context = await browser.newContext({
    ...(opts.storageState ? { storageState: opts.storageState } : {}),
    viewport: { width: 1280, height: 900 },
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    userAgent: USER_AGENT,
    deviceScaleFactor: 2,
  });
  await context.addInitScript(STEALTH_INIT);
  return { browser, context };
}

// context.newPage() 대신 이걸 써야 한다. headless일 때 첫 네비게이션 전에
// CDP Sec-CH-UA 오버라이드를 확실히 걸어야 하므로(경쟁 상태 방지) 이벤트가
// 아니라 페이지 생성 직후 동기적으로 적용한다.
export async function newStealthPage(
  context: BrowserContext,
  opts: { headless: boolean }
): Promise<Page> {
  const page = await context.newPage();
  if (opts.headless) await applyHeadlessUaOverride(context, page);
  return page;
}

// ── 사람 같은 입력 ──

// 인덱스 기반 의사난수(0~1). Math.random은 워크플로 재현성 때문에 피한다.
function jitter(seed: number): number {
  const x = Math.sin(seed * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}

// 문자별 랜덤 딜레이로 타이핑(사람처럼). fill()은 한 번에 값이 박혀 봇 티가 난다.
export async function humanType(page: Page, selector: string, text: string): Promise<void> {
  const el = page.locator(selector).first();
  await el.click({ timeout: 8000 });
  await el.fill("");
  for (let i = 0; i < text.length; i++) {
    await el.press(keyFor(text[i]), { delay: 40 + Math.floor(jitter(i) * 120) }).catch(async () => {
      // press가 특수문자에서 실패하면 type으로 폴백
      await el.type(text[i], { delay: 40 });
    });
  }
}

// 한 글자를 press로 넣기 어려운 경우가 있어, 일반 문자는 insertText로 처리.
function keyFor(ch: string): string {
  return ch;
}

// 지정 범위(ms) 안의 사람 같은 대기. seed로 재현성 유지.
export async function humanPause(page: Page, minMs: number, maxMs: number, seed: number): Promise<void> {
  const span = Math.max(0, maxMs - minMs);
  await page.waitForTimeout(minMs + Math.floor(jitter(seed) * span));
}

// ── 캡차 감지 ──
// 티스토리/카카오 발행·로그인 시 뜨는 dkaptcha 레이어.
// 실측 구조: <div class="capcha_layer"><div class="inner_layer"><div class="layer_body">
//              <div id="dkaptcha"><iframe src="https://dkaptcha.kakao.com/dkaptcha/quiz?...">
//            + <script src="https://dkaptcha.kakao.com/dkaptcha/api.js">
//
// ⚠️ 본문 텍스트 정규식(/자동입력 방지|보안문자|캡차|captcha/i)으로 판정하면 안 된다.
//    티스토리 에디터 페이지는 캡차가 없어도 항상 이 패턴에 걸린다(2026-07-31 실측):
//      - <head>에 구글 recaptcha 스크립트 3개("recaptcha__ko.js", "googleRecaptcha" CSS)
//      - 본문 인라인 JS의 모듈 목록에 "CommentCaptcha" 문자열
//    그래서 이 판정은 '항상 true'였고, 정상 저장된 임시저장까지 캡차 실패로 뒤집었다.
//    반드시 dkaptcha 고유 마커 + 실제 표시 여부로만 판정한다.
// 캡차 레이어의 컨테이너 셀렉터. 이 엘리먼트는 '보이는' 것만 인정한다
// (에디터가 빈 컨테이너를 미리 박아두는 경우 오탐 방지).
const CAPTCHA_LAYER_SELECTOR = "#dkaptcha, .capcha_layer, .captcha_layer";

// dkaptcha 고유 리소스 셀렉터 — 정상 에디터 페이지에는 'dkaptcha' 문자열이
// 단 한 번도 없고(실측), 캡차가 뜨면 iframe·script로 반드시 실린다.
const CAPTCHA_RESOURCE_SELECTOR = "iframe[src*='dkaptcha'], script[src*='dkaptcha']";

/**
 * 저장된 페이지 HTML에 캡차가 실제로 떴는지 판정한다(브라우저 없이).
 *
 * 진단 덤프(`failures/<실패>/page.html`) 회귀 테스트용이며, detectCaptcha와 같은
 * 마커를 본다. 정상 에디터 페이지가 캡차로 오판되지 않는지 여기서 고정한다.
 */
export function htmlHasCaptcha(html: string): boolean {
  return /\bdkaptcha\b/i.test(html);
}

export async function detectCaptcha(page: Page): Promise<boolean> {
  return (await page.evaluate(`(() => {
    if (document.querySelector(${JSON.stringify(CAPTCHA_RESOURCE_SELECTOR)})) return true;
    var nodes = document.querySelectorAll(${JSON.stringify(CAPTCHA_LAYER_SELECTOR)});
    for (var i = 0; i < nodes.length; i++) {
      var rect = nodes[i].getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return true;
    }
    return false;
  })()`)) as boolean;
}
