// 티스토리 자동 예약 발행 — Playwright 브라우저 자동화.
//
// ⚠️ 티스토리 에디터 DOM은 비공개이며 수시로 바뀔 수 있다.
//    셀렉터는 아래 SELECTORS 블록에 모아 두었으니, 동작이 깨지면 여기를 조정한다.
//    디버깅 시 TISTORY_HEADFUL=1 로 실행하면 브라우저가 보인다.
//
// 사전 준비: `npm run tistory:login` 으로 세션(tistory-session.json) 1회 저장 필요.

import path from "node:path";
import fs from "node:fs";
import { type Browser, type BrowserContext, type Page } from "playwright";
import { dataDir } from "./db";
import { blogUrl } from "./blog-url";
import { launchStealth, newStealthPage, humanType, humanPause, detectCaptcha } from "./browser-stealth";
import {
  countBodyImages,
  editSafetyViolations,
  replaceIntroParagraph,
} from "./post-edit-rewrite";

const SESSION_PATH = path.join(dataDir(), "tistory-session.json");
const HEADFUL = process.env.TISTORY_HEADFUL === "1";
// 디버깅용 슬로우 모션(ms). TISTORY_SLOWMO=1000 이면 동작마다 1초 지연.
// 미설정 시 헤드풀이면 기본 800ms, headless면 0.
const SLOWMO = process.env.TISTORY_SLOWMO
  ? Number(process.env.TISTORY_SLOWMO)
  : HEADFUL
  ? 800
  : 0;

// ── 작성 체류 시간(totalWritingTimeMs 대응) ──────────────────────
// 티스토리 에디터는 발행 시 `totalWritingTimeMs`(에디터 로드 후 경과 시간)를
// 서버로 함께 보낸다(post-editor.min.js: `qa() = za + (Date.now() - Ha)`).
// 우리 자동화는 12,000자 글을 40초에 완성해 이 값이 사람이라면 불가능한 수치로
// 찍혔고, 2026-07-15에 이 신호가 50건 연속 기록된 직후 계정에 캡차 플래그
// (`needCaptcha: true`)가 켜졌다. 브라우저 지문 위장으로는 가릴 수 없는,
// 우리가 자발적으로 제출하는 값이므로 실제로 시간을 흘려보내 정상화한다.
// 부수 효과로 에디터의 10초 주기 자동저장도 그만큼 쌓여 draft 이력이 자연스러워진다.
const WRITING_DWELL_MS = process.env.TISTORY_WRITING_DWELL_MS
  ? Number(process.env.TISTORY_WRITING_DWELL_MS)
  : 180_000; // 3분 — 2026-07-28 테스트값

// ── 셀렉터 모음 (2026-06 라이브 DOM 검증 완료) ──────────────────
// scripts/tistory-inspect.ts 로 실제 구조를 덤프해 확정한 값들.
const SELECTORS = {
  // 신규 글 작성 페이지.
  // 상수가 아니라 함수인 이유: blogUrl()은 TISTORY_BLOG_URL 미설정 시 throw하는데,
  // 모듈 로드 시점에 평가하면 이 파일을 import하는 것만으로 전부 터진다(테스트 포함).
  newPostUrl: () => `${blogUrl()}/manage/newpost/`,
  // 기존 글 수정 페이지 — newpost 에디터에 글 내용이 로드된 상태로 열린다.
  editPostUrl: (postId: number) => `${blogUrl()}/manage/newpost/${postId}`,
  // 제목
  titleInput: "#post-title-inp",
  // 에디터 모드: '기본모드' 버튼 → 'HTML' 항목
  modeButton: "#editor-mode-layer-btn-open",
  htmlModeOption: "#editor-mode-html-tistory",
  // HTML 모드 본문은 메인 문서의 CodeMirror 인스턴스
  // 카테고리: 버튼 → #category-list 안의 #category-item-{id}
  categoryButton: "#category-btn",
  categoryList: "#category-list",
  categoryItems: "#category-list .mce-menu-item",
  // 본문 이미지 업로드: 툴바 이미지 아이콘(.mce-i-image, 부모 button) → 배너 #attach-image('사진')
  imageIcon: ".mce-i-image",
  attachImage: "#attach-image",
  // 태그
  tagInput: "#tagText",
  // 발행 레이어 열기("완료")
  publishLayerButton: "#publish-layer-btn",
  // 발행 레이어(ReactModal)
  publishLayer: ".editor_layer",
  // 공개 범위 라디오 (name=basicSet: 20=공개, 15=공개보호, 0=비공개)
  visibilityPublic: "#open20",
  // 홈주제: dl#home_subject 안의 드롭다운 버튼 → 옵션 메뉴에서 항목 클릭
  homeTopicButton: "#home_subject button.select_btn",
  // 발행 시점 토글 버튼: '예약'
  dateReserveButton: "button.btn_date:has-text('예약')",
  // 최종 발행
  finalPublishButton: "#publish-btn",
  // 임시저장 — 에디터 하단 `span.btn.btn-draft` 안의 'action' 앵커.
  // 옆의 `a.count`는 임시저장함 목록을 여는 버튼이므로 절대 누르지 않는다.
  draftSaveButton: ".btn-draft a.action",
} as const;

// 임시저장 저장 API. 새 임시저장은 `/manage/drafts`, 기존 건 갱신은 `/manage/drafts/{sequence}`.
// 응답: {"success":true,"total":N,"draft":{"sequence":N}}
const DRAFT_SAVE_PATH = /\/manage\/drafts(\/\d+)?$/;

export interface UploadParams {
  title: string;
  html: string;
  tags: string[];
  category: string | null;
  thumbnailPath: string | null; // 대표 이미지 파일 경로 (jpg)
  imageAlt?: string | null; // 검증된 시각 브리프에서 생성한 본문 이미지 설명.
  // 본문 삽화 — 대표 이미지 뒤에 순서대로 업로드해 H2 경계에 분산 삽입한다.
  // 비어 있으면 대표 이미지 1장만 넣는 기존 동작과 같다.
  bodyImages?: { path: string; alt: string }[];
  scheduledAt: Date;
  homeTopic?: string | null; // 티스토리 '홈주제' (예: "IT·인터넷"). 없으면 미선택.
  // 단계별 진행 콜백 (UI 프로그레스용). label: 한글 단계명, pct: 0~100
  onProgress?: (label: string, pct: number) => void;
  signal?: AbortSignal;
  onSubmissionStart?: () => void;
}

export interface UploadResult {
  url?: string;
  verifiedInList?: boolean;
  verifiedTitle?: string | null;
  verifiedScheduledAtText?: string | null;
  verificationError?: string | null;
  // 임시저장 모드에서 티스토리가 부여한 임시저장 번호(사람이 이어서 발행할 대상 식별용).
  draftSequence?: number | null;
}

export interface EditPostParams {
  postId: number; // 티스토리 글 번호 (URL의 /숫자)
  newTitle: string;
  newIntro: string | null; // 도입부(첫 문단) 교체 텍스트. null이면 제목만 변경.
  onProgress?: (label: string, pct: number) => void;
  signal?: AbortSignal;
  onSubmissionStart?: () => void;
}

export interface EditPostResult {
  url?: string;
  introReplaced: boolean; // 도입부 문단을 실제로 교체했는지
  imagesBefore: number;
  imagesAfter: number;
  bodyLenBefore: number;
  bodyLenAfter: number;
}

export class TistoryPublishError extends Error {
  constructor(
    message: string,
    readonly step: string,
    readonly diagnosticsDir: string | null,
    // 티스토리 서버가 발행을 '확실히 거부'했음을 나타낸다(예: 하루 50개 한도 초과).
    // 이 경우 발행이 실제로 걸리지 않은 것이 확실하므로, uncertain이 아닌 failed로 처리한다.
    readonly rejected: boolean = false
  ) {
    super(message);
    this.name = "TistoryPublishError";
  }
}

// 티스토리 네이티브 alert가 발행을 거부했을 때의 메시지 패턴.
// alert가 뜨면 발행 레이어가 안 닫히고 글이 등록되지 않는다(실측 확인).
const PUBLISH_REJECT_PATTERNS: { pattern: RegExp; label: string }[] = [
  { pattern: /하루에 작성할 수 있는 글은 최대/, label: "티스토리 하루 발행 한도(50개) 초과" },
  { pattern: /최대 \d+개까지/, label: "티스토리 발행 개수 한도 초과" },
];

function classifyDialogRejection(messages: string[]): string | null {
  for (const message of messages) {
    for (const { pattern, label } of PUBLISH_REJECT_PATTERNS) {
      if (pattern.test(message)) return `${label}: "${message.trim()}"`;
    }
  }
  return null;
}

// 캡차 감지 시 던지는 메시지. 발행이 확실히 안 됐으므로(rejected) uncertain이 아닌 failed로 분류된다.
// 이 캡차는 계정에 걸린 서버 플래그(needCaptcha)의 결과이므로 재시도·설정 변경으로
// 풀리지 않는다. 자세한 배경은 tistory-captcha-flag.ts 참고.
const CAPTCHA_MESSAGE =
  "카카오 캡차(자동입력 방지)가 감지되어 발행이 차단되었습니다. 계정에 걸린 캡차 플래그가 꺼질 때까지 자동 발행은 불가하니, 티스토리 관리자에서 직접 발행해주세요.";

// 임시저장(POST /manage/drafts)은 원래 캡차 게이트를 타지 않는다. 그런데도 저장이
// 실패하면서 캡차 레이어가 떠 있다면 티스토리가 정책을 바꾼 것이다 — 발행 경로와
// 안내가 달라야 하므로(임시저장까지 막히면 인계 모드 자체가 불가) 메시지를 분리한다.
const DRAFT_CAPTCHA_MESSAGE =
  "임시저장이 카카오 캡차로 막혔습니다. 임시저장은 원래 캡차를 타지 않으므로 티스토리 정책 변경일 수 있습니다. 티스토리 관리자에서 직접 임시저장/발행해주세요.";

function assertSession() {
  if (!fs.existsSync(SESSION_PATH)) {
    throw new Error(
      `티스토리 로그인 세션이 없습니다. 먼저 \`npm run tistory:login\`을 실행하세요. (${SESSION_PATH})`
    );
  }
}

function safeFileSegment(value: string): string {
  return value
    .trim()
    .replace(/[^a-zA-Z0-9가-힣._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60) || "untitled";
}

async function saveFailureDiagnostics(params: {
  page: Page | null;
  title: string;
  step: string;
  message: string;
}): Promise<string | null> {
  if (!params.page) return null;

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = path.join(
    dataDir(),
    "failures",
    `${stamp}-${safeFileSegment(params.title)}`
  );
  fs.mkdirSync(dir, { recursive: true });

  const url = params.page.url();
  const metadata = {
    title: params.title,
    step: params.step,
    message: params.message,
    url,
    capturedAt: new Date().toISOString(),
  };

  fs.writeFileSync(
    path.join(dir, "metadata.json"),
    JSON.stringify(metadata, null, 2),
    "utf8"
  );

  await params.page
    .screenshot({ path: path.join(dir, "screenshot.png"), fullPage: true })
    .catch(() => {});

  const html = await params.page.content().catch(() => "");
  if (html) fs.writeFileSync(path.join(dir, "page.html"), html, "utf8");

  return dir;
}

// ── 공통 브라우저 세션 래퍼 ──────────────────────────────────────
// 발행/수정 함수의 공통 골격(기동→세션 확인→dialog 수락→이동→로그인 체크→
// 실패 진단 저장→헤드풀 대기→종료)을 한 곳으로 모은다.
// 티스토리 에디터 변경 시 이 골격은 여기 한 곳만 고치면 된다.

interface EditorSessionContext {
  page: Page;
  // 진행 로그 + onProgress 통지. step(메시지, [진행률 0~100, 단계 라벨])
  step: (msg: string, pct?: number, label?: string) => void;
  // 실패 시 진단 metadata에 기록될 현재 단계명 설정
  setStep: (name: string) => void;
  // 지금까지 티스토리가 띄운 네이티브 dialog(alert/confirm) 메시지 목록.
  // 발행 클릭 후 한도 초과 등 거부 alert를 감지하는 데 쓴다.
  getDialogMessages: () => string[];
}

interface EditorSessionOptions {
  url: string; // 열어갈 에디터 URL
  tag: string; // 콘솔 로그 프리픽스
  diagnosticsTitle: string; // 실패 진단 폴더명에 쓸 제목
  clipboard?: boolean; // 본문 paste 주입에 클립보드 권한 필요 여부
  // 임시저장 복원 팝업 처리: 신규 글은 '취소'(새 글), 기존 글 수정은 '확인'(원본 로드)
  restorePopup: "cancel" | "confirm";
  onProgress?: (label: string, pct: number) => void;
  signal?: AbortSignal;
}

async function withTistoryEditor<T>(
  opts: EditorSessionOptions,
  run: (ctx: EditorSessionContext) => Promise<T>
): Promise<T> {
  assertSession();

  const step = (msg: string, pct?: number, label?: string) => {
    console.log(`${opts.tag} ${msg}`);
    if (pct !== undefined) opts.onProgress?.(label ?? msg, pct);
  };
  let currentStep = "init";
  const setStep = (name: string) => {
    currentStep = name;
  };

  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  // 티스토리 native dialog(alert/confirm) 메시지 누적 — 발행 거부 alert 감지에 쓴다.
  const dialogMessages: string[] = [];
  const onAbort = () => {
    void context?.close().catch(() => {});
    void browser?.close().catch(() => {});
  };
  opts.signal?.throwIfAborted();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    // 봇 탐지 회피(stealth) 옵션으로 브라우저를 띄운다 — 캡차 트리거 확률을 낮춘다.
    const launched = await launchStealth({ headless: !HEADFUL, slowMo: SLOWMO, storageState: SESSION_PATH });
    browser = launched.browser;
    context = launched.context;
    opts.signal?.throwIfAborted();
    if (opts.clipboard) {
      await context
        .grantPermissions(["clipboard-read", "clipboard-write"], { origin: blogUrl() })
        .catch(() => {});
    }
    page = await newStealthPage(context, { headless: !HEADFUL });

    // 티스토리는 모드 전환·이탈 시 native confirm()을 띄운다 → 항상 수락.
    // 발행 클릭 후 한도 초과 같은 거부 alert도 여기로 오므로 메시지를 모아둔다.
    page.on("dialog", (dialog) => {
      dialogMessages.push(dialog.message());
      dialog.accept().catch(() => {});
    });
    const getDialogMessages = () => [...dialogMessages];

    setStep("에디터 페이지 이동");
    step("에디터 페이지 여는 중...", 5, "에디터 여는 중");
    await page.goto(opts.url, { waitUntil: "domcontentloaded" });

    if (/auth\/login|accounts\.kakao/.test(page.url())) {
      throw new Error("티스토리 세션이 만료되었습니다. `npm run tistory:login`으로 다시 로그인하세요.");
    }

    setStep("복원 팝업 처리");
    if (opts.restorePopup === "cancel") await dismissRestorePopup(page);
    else await confirmRestoreForEdit(page);

    await page.locator(SELECTORS.titleInput).waitFor({ state: "visible", timeout: 15000 });

    return await run({ page, step, setStep, getDialogMessages });
  } catch (err) {
    if (opts.signal?.aborted) {
      throw opts.signal.reason instanceof Error
        ? opts.signal.reason
        : new DOMException("발행 작업이 취소되었습니다.", "AbortError");
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${opts.tag} ❌ 실패 [단계: ${currentStep}] → ${msg}`);
    const diagnosticsDir = await saveFailureDiagnostics({
      page,
      title: opts.diagnosticsTitle,
      step: currentStep,
      message: msg,
    }).catch((diagnosticsErr) => {
      console.error(
        `${opts.tag} 실패 진단 저장 실패 → ${diagnosticsErr instanceof Error ? diagnosticsErr.message : String(diagnosticsErr)}`
      );
      return null;
    });
    if (diagnosticsDir) {
      console.error(`${opts.tag} 실패 진단 저장: ${diagnosticsDir}`);
    }
    // 헤드풀이면 멈춘 화면을 볼 수 있도록 잠시 열어둔다.
    if (HEADFUL && browser) {
      console.error(`${opts.tag} 헤드풀 모드 — 15초간 브라우저를 열어둡니다. 화면을 확인하세요.`);
      await new Promise((r) => setTimeout(r, 15000));
    }
    // 발행이 '확실히 안 된' 경우(한도 초과 alert, 캡차)는 글이 등록되지 않은 것이
    // 확실하므로 rejected=true로 표시해 uncertain이 아닌 failed로 흘린다.
    const rejection = classifyDialogRejection(dialogMessages);
    if (rejection) {
      throw new TistoryPublishError(`[${currentStep}] ${rejection}`, currentStep, diagnosticsDir, true);
    }
    if (msg.includes(CAPTCHA_MESSAGE) || msg.includes(DRAFT_CAPTCHA_MESSAGE)) {
      throw new TistoryPublishError(`[${currentStep}] ${msg}`, currentStep, diagnosticsDir, true);
    }
    throw new TistoryPublishError(`[${currentStep}] ${msg}`, currentStep, diagnosticsDir);
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}

// 발행 직전 체류 — totalWritingTimeMs를 사람 수준으로 만든다(WRITING_DWELL_MS 참고).
// 30초 단위로 쪼개 기다리며 매 구간 abort를 확인한다(배치 취소가 3분간 막히면 안 된다).
// 에디터의 자동저장(10초 주기)이 이 시간 동안 돌아 draft 이력도 함께 쌓인다.
async function dwellForWritingTime(
  page: Page,
  step: EditorSessionContext["step"],
  signal?: AbortSignal
): Promise<void> {
  if (WRITING_DWELL_MS <= 0) return;
  const totalSec = Math.round(WRITING_DWELL_MS / 1000);
  step(`작성 체류 ${totalSec}초 (totalWritingTimeMs 정상화)...`, 70, "작성 체류");
  const SLICE_MS = 30_000;
  let elapsed = 0;
  while (elapsed < WRITING_DWELL_MS) {
    signal?.throwIfAborted();
    const slice = Math.min(SLICE_MS, WRITING_DWELL_MS - elapsed);
    await page.waitForTimeout(slice);
    elapsed += slice;
    if (elapsed < WRITING_DWELL_MS) {
      step(`작성 체류 ${Math.round(elapsed / 1000)}/${totalSec}초`);
    }
  }
  signal?.throwIfAborted();
}

// 여러 후보 셀렉터 중 먼저 보이는 것을 클릭. 모두 실패하면 throw.
async function clickFirst(page: Page, selector: string, label: string, timeout = 8000) {
  const loc = page.locator(selector).first();
  try {
    await loc.waitFor({ state: "visible", timeout });
    await loc.click();
  } catch {
    throw new Error(`[tistory] '${label}' 요소를 찾지 못했습니다. 셀렉터 확인 필요: ${selector}`);
  }
}

async function fillFirst(page: Page, selector: string, value: string, label: string, timeout = 8000) {
  const loc = page.locator(selector).first();
  try {
    await loc.waitFor({ state: "visible", timeout });
    await loc.fill(value);
  } catch {
    throw new Error(`[tistory] '${label}' 입력란을 찾지 못했습니다. 셀렉터 확인 필요: ${selector}`);
  }
}

// 카테고리·홈주제 매칭용 정규화.
// 선두 "- " 제거, 소문자화, 구분어(및/and)·기호·공백 제거 → 글자/숫자/한글만 남김.
// 앱 저장값과 티스토리 표기의 구분 기호 차이를 흡수 (예: "ChatGPT · OpenAI" ↔ "ChatGPT & OpenAI").
export function normalizeTopicName(s: string): string {
  return s
    .replace(/^[-\s]+/, "")
    .toLowerCase()
    .replace(/및|and/g, "")
    .replace(/[^a-z0-9가-힣]/g, "");
}

/**
 * 글 1개를 티스토리에 예약글로 등록.
 * 셀렉터가 깨지면 SELECTORS 블록을 조정한다 (라이브 검증 필수).
 */
export async function uploadScheduledPost(params: UploadParams): Promise<UploadResult> {
  return withTistoryEditor(
    {
      url: SELECTORS.newPostUrl(),
      tag: `[tistory:"${params.title.slice(0, 20)}"]`,
      diagnosticsTitle: params.title,
      clipboard: true, // 본문 붙여넣기(paste)에 클립보드 접근이 필요.
      restorePopup: "cancel",
      onProgress: params.onProgress,
      signal: params.signal,
    },
    async ({ page, step, setStep, getDialogMessages }) => {
      return runUpload(page, step, setStep, params, getDialogMessages);
    }
  );
}

/**
 * 글 1개를 티스토리 '임시저장함'에 넣는다 (발행하지 않음).
 *
 * 캡차 플래그가 켜진 계정에서 자동 발행이 막힐 때 쓰는 경로다. 임시저장은
 * `POST /manage/drafts`로 처리되며 발행(`POST /manage/post.json`)과 달리
 * dkaptcha 게이트를 타지 않는다(실측 확인). 본문·제목·태그·카테고리·이미지까지
 * 자동화가 전부 만들어 두고, 사람은 티스토리 관리자에서 임시저장 글을 열어
 * 예약 시각만 지정하고 발행 버튼(캡차 1회)만 누르면 된다.
 *
 * 임시저장 payload에는 예약 시각이 담기지 않으므로 params.scheduledAt은
 * 앱 내부의 '이 글을 언제 올릴 계획인지' 기록으로만 쓰인다.
 */
export async function saveDraftPost(params: UploadParams): Promise<UploadResult> {
  return withTistoryEditor(
    {
      url: SELECTORS.newPostUrl(),
      tag: `[tistory:draft:"${params.title.slice(0, 20)}"]`,
      diagnosticsTitle: params.title,
      clipboard: true,
      restorePopup: "cancel",
      onProgress: params.onProgress,
      signal: params.signal,
    },
    async ({ page, step, setStep }) => runDraftSave(page, step, setStep, params)
  );
}

async function runDraftSave(
  page: Page,
  step: EditorSessionContext["step"],
  setStep: EditorSessionContext["setStep"],
  params: UploadParams
): Promise<UploadResult> {
  await composePost(page, step, setStep, params);

  setStep("임시저장 클릭");
  step("임시저장 클릭...", 90, "임시저장");
  // 임시저장 응답을 가로채 sequence를 확보한다. 클릭 전에 대기를 걸어야 놓치지 않는다.
  const savePromise = page
    .waitForResponse(
      (response) =>
        DRAFT_SAVE_PATH.test(new URL(response.url()).pathname) &&
        response.request().method() === "POST",
      { timeout: 20_000 }
    )
    .catch(() => null);

  const button = page.locator(SELECTORS.draftSaveButton).first();
  await button.waitFor({ state: "visible", timeout: 8000 }).catch(() => {
    throw new Error(`[tistory] '임시저장' 버튼을 찾지 못했습니다. 셀렉터 확인 필요: ${SELECTORS.draftSaveButton}`);
  });
  // 에디터는 이미지 업로드 중(uploadProgressCount>0)이거나 직전 저장 후 2초가 지나지
  // 않으면 클릭을 무시한다(post-editor.min.js). 본문 주입 뒤 체류를 지났으니 둘 다
  // 해소된 상태지만, 자동저장과 겹치는 순간을 피하려 한 번 더 여유를 둔다.
  await page.waitForTimeout(2500);
  params.signal?.throwIfAborted();
  await button.click({ timeout: 8000 });

  const response = await savePromise;
  const body =
    response && response.ok()
      ? ((await response.json().catch(() => null)) as DraftSaveBody | null)
      : null;
  const outcome = classifyDraftSave({
    status: response ? response.status() : null,
    body,
  });
  if (!outcome.ok) {
    // 저장이 안 됐을 때만 캡차를 본다. 캡차는 실패의 '원인 설명'이지 판정 근거가 아니다.
    if (await detectCaptcha(page)) throw new Error(DRAFT_CAPTCHA_MESSAGE);
    throw new Error(outcome.error);
  }

  step(
    `임시저장 완료 — sequence ${outcome.sequence} (임시저장 총 ${outcome.total ?? "?"}개)`,
    100,
    "임시저장 완료"
  );
  return { draftSequence: outcome.sequence };
}

interface DraftSaveBody {
  success?: boolean;
  total?: number;
  draft?: { sequence?: number };
}

export type DraftSaveOutcome =
  | { ok: true; sequence: number; total: number | null }
  | { ok: false; error: string };

/**
 * 임시저장(`POST /manage/drafts`) 응답만으로 성공/실패를 판정한다.
 *
 * ⚠️ 이 판정에 캡차를 섞으면 안 된다. 2026-07-31 사고에서는 저장이 성공한 뒤에
 * 캡차 검사를 돌려 그 결과로 실패를 throw했다. 캡차 감지가 오탐(에디터 페이지의
 * recaptcha·CommentCaptcha 문자열)이었기 때문에, 티스토리 임시저장함에는 글이
 * 정상 저장됐는데 앱은 전부 실패로 기록했다 — 사람이 발행할 대기열에 아무것도
 * 뜨지 않고, 배치는 첫 항목 실패 후 남은 37개를 통째로 취소했다.
 *
 * 티스토리가 저장을 받아줬으면(success + sequence) 무조건 성공이다.
 */
export function classifyDraftSave(input: {
  status: number | null;
  body: DraftSaveBody | null;
}): DraftSaveOutcome {
  if (input.status === null) {
    return { ok: false, error: "임시저장 요청을 확인하지 못했습니다 (응답 없음). 티스토리 임시저장함을 직접 확인하세요." };
  }
  if (input.status < 200 || input.status >= 300) {
    return { ok: false, error: `임시저장 실패 — HTTP ${input.status}` };
  }
  const sequence = typeof input.body?.draft?.sequence === "number" ? input.body.draft.sequence : null;
  if (input.body?.success !== true || sequence === null) {
    return {
      ok: false,
      error: `임시저장 응답을 해석하지 못했습니다: ${JSON.stringify(input.body)?.slice(0, 200)}`,
    };
  }
  return { ok: true, sequence, total: typeof input.body.total === "number" ? input.body.total : null };
}

// 제목·이미지·카테고리·태그·본문을 에디터에 채우고 작성 체류까지 마친다.
// 발행 모드와 임시저장 모드가 완전히 동일한 순서로 글을 만들도록 공유한다.
async function composePost(
  page: Page,
  step: EditorSessionContext["step"],
  setStep: EditorSessionContext["setStep"],
  params: UploadParams
): Promise<void> {
    // 본문 이미지: 기본모드에서 에디터로 업로드 → 티스토리가 [##_Image|...] 플레이스홀더 삽입.
    // 이후 HTML 모드로 전환해 그 플레이스홀더 문자열을 추출, 대표 이미지는 첫 문단 뒤에,
    // 나머지는 H2 경계에 분산 삽입한다.
    // (본문 첫 이미지가 티스토리에서 자동으로 대표이미지가 되므로 별도 대표이미지 업로드 불필요.)
    //
    // 본문 이미지 업로드가 실패하면 그 장만 건너뛴다 — 대표 이미지만 있으면 발행은 가능하다.
    const bodyImages = params.bodyImages ?? [];
    if (params.thumbnailPath) {
      if (!params.imageAlt?.trim()) throw new Error("대표 이미지 설명(alt)이 없습니다.");
      setStep("본문 이미지 업로드");
      step("본문 이미지 업로드...", 20, "이미지 업로드");
      await uploadBodyImage(page, params.thumbnailPath);

      for (const [index, image] of bodyImages.entries()) {
        params.signal?.throwIfAborted();
        step(`본문 삽화 업로드 ${index + 1}/${bodyImages.length}...`, 22 + index * 3, "이미지 업로드");
        try {
          await uploadBodyImage(page, image.path);
        } catch (error) {
          // 삽화는 부가 요소 — 실패해도 발행을 막지 않는다.
          step(
            `본문 삽화 ${index + 1} 업로드 실패, 건너뜀: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
    }

    setStep("HTML 모드 전환");
    step("HTML 모드 전환...", 35, "본문 준비");
    await switchToHtmlMode(page);

    // 업로드로 삽입된 이미지 플레이스홀더 추출 (업로드 순서 = 배열 순서)
    let imagePlaceholder: string | null = null;
    let bodyPlaceholders: string[] = [];
    if (params.thumbnailPath) {
      const placeholders = await extractImagePlaceholders(page);
      if (placeholders.length === 0) throw new Error("대표 이미지 플레이스홀더를 추출하지 못했습니다.");
      imagePlaceholder = placeholders[0];
      // 업로드에 성공한 삽화만 alt를 붙여 남긴다. 업로드 실패로 장수가 어긋나면
      // 추출된 개수를 신뢰한다 (alt는 순서대로 대응).
      bodyPlaceholders = placeholders.slice(1).map((placeholder, index) =>
        withImageAlt(placeholder, bodyImages[index]?.alt ?? params.imageAlt)
      );
      step(`이미지 플레이스홀더 확보: 대표 1장 + 삽화 ${bodyPlaceholders.length}장`);
    }

    // ⚠️ 이미지 업로드의 비동기 콜백이 본문을 '이미지만 있던 상태'로 되돌리는 race가 있다.
    //    → 제목/카테고리/태그를 먼저 처리하고, 본문 주입을 '가장 마지막'에 해서 덮어쓰임을 방지.
    setStep("제목 입력");
    step("제목 입력...", 45, "제목·태그");
    // 사람처럼 문자별 딜레이로 입력(fill 한방 입력은 봇 티가 난다). 실패 시 fillFirst 폴백.
    await humanType(page, SELECTORS.titleInput, params.title).catch(() =>
      fillFirst(page, SELECTORS.titleInput, params.title, "제목")
    );
    await humanPause(page, 200, 500, 10);

    if (params.category) {
      setStep("카테고리 선택");
      step(`카테고리 선택: ${params.category}`, 50, "카테고리");
      await selectCategory(page, params.category);
    }

    if (params.tags.length > 0) {
      setStep("태그 입력");
      step(`태그 입력: ${params.tags.join(", ")}`, 55, "태그");
      await addTags(page, params.tags);
    }

    // 이미지 비동기 콜백이 확실히 끝난 뒤 본문을 마지막에 주입.
    setStep("본문 주입");
    step("본문 HTML 주입 (마지막)...", 65, "본문 입력");
    await page.waitForTimeout(1500);
    const finalHtml = imagePlaceholder
      ? insertImagesIntoBody(
          params.html,
          withImageAlt(imagePlaceholder, params.imageAlt),
          bodyPlaceholders
        )
      : params.html;
    if (params.thumbnailPath) assertRequiredImageMarkup(finalHtml);
    await injectHtml(page, finalHtml);

    // 발행 직전 본문 길이 확인 (본문 유실 디버깅)
    const bodyLen = await page.evaluate(`(() => {
      var cmEl = document.querySelector(".CodeMirror");
      var cm = cmEl && cmEl.CodeMirror ? cmEl.CodeMirror.getValue().length : -1;
      var ta = document.querySelector("#editor-tistory");
      return cm + "/" + (ta ? ta.value.length : -1);
    })()`);
    step(`발행 직전 본문 길이 (CM/textarea): ${bodyLen}`);

    // 발행 payload의 totalWritingTimeMs가 사람 수준이 되도록 체류. 자세한 근거는
    // WRITING_DWELL_MS 정의 참고. 본문 주입 직후(= 발행 레이어 열기 전)에 기다려야
    // 에디터의 10초 주기 자동저장이 '작성 중' 상태로 쌓인다.
    setStep("작성 체류");
    await dwellForWritingTime(page, step, params.signal);
}

async function runUpload(
  page: Page,
  step: EditorSessionContext["step"],
  setStep: EditorSessionContext["setStep"],
  params: UploadParams,
  getDialogMessages: EditorSessionContext["getDialogMessages"]
): Promise<UploadResult> {
    await composePost(page, step, setStep, params);

    setStep("발행 레이어 열기");
    step("발행 레이어 열기...", 80, "발행 설정");
    await clickFirst(page, SELECTORS.publishLayerButton, "발행 레이어 열기");
    await page.locator(SELECTORS.publishLayer).waitFor({ state: "visible", timeout: 8000 });

    setStep("공개 설정");
    await page.locator(SELECTORS.visibilityPublic).check({ timeout: 4000 }).catch(() => {});

    if (params.homeTopic) {
      setStep("홈주제 선택");
      step(`홈주제 선택: ${params.homeTopic}`, 84, "홈주제");
      await selectHomeTopic(page, params.homeTopic);
    }

    setStep("예약 설정");
    step(`예약 시각 설정: ${params.scheduledAt.toLocaleString()}`, 88, "예약 시각");
    await setReservation(page, params.scheduledAt);

    // 발행 직전 실제 입력값을 읽어 로그 (예약 검증 실패 디버깅용)
    const layer = page.locator(SELECTORS.publishLayer);
    const dateText = (await layer.locator(".box_date").first().textContent().catch(() => "?"))?.trim();
    const hourVal = await layer.locator("#dateHour").inputValue().catch(() => "?");
    const minVal = await layer.locator("#dateMinute").inputValue().catch(() => "?");
    const reserveOn = await layer.locator("button.btn_date.on").first().textContent().catch(() => "?");
    step(`발행 직전 상태 → 토글:'${reserveOn?.trim()}' 날짜:'${dateText}' 시:'${hourVal}' 분:'${minVal}'`);

    setStep("최종 발행 클릭");
    step("최종 발행 클릭...", 95, "발행 중");
    const finalPublishButton = page.locator(SELECTORS.finalPublishButton).first();
    await finalPublishButton.waitFor({ state: "visible", timeout: 8000 });
    // Resolve Playwright actionability before committing the durable submission fence.
    await finalPublishButton.click({ trial: true, timeout: 4000 });
    params.signal?.throwIfAborted();
    params.onSubmissionStart?.();
    // No await belongs between the durable fence above and dispatching the real click.
    await finalPublishButton.click({ timeout: 8000 });
    await page.waitForTimeout(2500);

    // 발행 결과 검증: 레이어가 닫히고 newpost를 벗어났는지 확인.
    const url = page.url();
    const layerStillOpen = await layer.isVisible().catch(() => false);
    // 티스토리가 native alert로 발행을 거부했는지 먼저 확인(하루 50개 한도 등).
    // 이 alert는 dialog 핸들러가 수락하며 메시지를 모아둔다. 발행 클릭 후 뜬 것만 본다.
    const rejection = classifyDialogRejection(getDialogMessages());
    // 카카오 캡차(dkaptcha) 레이어가 떴는지 — 봇은 못 풀므로 발행이 막힌다.
    const captcha = await detectCaptcha(page);

    const leftEditor = !/\/manage\/newpost/.test(url);
    step(`발행 후 → URL:'${url}' 레이어열림:${layerStillOpen}${captcha ? " 캡차:true" : ""} ${rejection ? "거부:'" + rejection + "'" : ""}`);

    // 캡차가 떴으면 글이 등록되지 않은 것이 확실 → 명확한 실패(수동 처리 필요)로 분류.
    if (captcha) {
      if (HEADFUL) {
        step("⚠️ 카카오 캡차가 감지되었습니다. 60초간 화면을 열어둡니다 — 직접 캡차를 풀 수 있습니다.");
        await page.waitForTimeout(60000);
        // 사람이 캡차를 풀고 발행이 완료됐는지 재확인
        if (!/\/manage\/newpost/.test(page.url()) && !(await detectCaptcha(page))) {
          step("캡차 수동 해결 감지 — 발행 진행");
        } else {
          throw new Error(CAPTCHA_MESSAGE);
        }
      } else {
        throw new Error(CAPTCHA_MESSAGE);
      }
    }

    // 발행 거부 alert가 있으면 글이 등록되지 않은 것이 확실 → catch에서 rejected=true로 분류됨.
    if (rejection) {
      if (HEADFUL) {
        step("⚠️ 티스토리가 발행을 거부했습니다. 20초간 화면을 열어둡니다.");
        await page.waitForTimeout(20000);
      }
      throw new Error(rejection);
    }

    if (!leftEditor && layerStillOpen) {
      // 발행이 안 됐다 — 헤드풀이면 화면을 볼 수 있게 잠시 멈춘다.
      if (HEADFUL) {
        step("⚠️ 발행이 완료되지 않은 것으로 보입니다. 20초간 화면을 열어둡니다.");
        await page.waitForTimeout(20000);
      }
      throw new Error(
        "발행 미완료 — 레이어가 닫히지 않음. 예약 설정/발행 버튼 확인 필요"
      );
    }

    const listVerification = await verifyScheduledPostInList(page, params.title).catch((err) => ({
      verifiedInList: false,
      verifiedTitle: null,
      verifiedScheduledAtText: null,
      verificationError: err instanceof Error ? err.message : String(err),
    }));
    step(
      listVerification.verifiedInList
        ? `관리자 목록 예약 확인: ${listVerification.verifiedTitle ?? params.title}`
        : `관리자 목록 예약 확인 실패: ${listVerification.verificationError ?? "목록에서 제목을 찾지 못함"}`
    );
    step(`완료. 결과 URL: ${url}`);
    return { url: /tistory\.com\/\d+/.test(url) ? url : undefined, ...listVerification };
}

async function verifyScheduledPostInList(page: Page, title: string): Promise<Required<Pick<UploadResult, "verifiedInList" | "verifiedTitle" | "verifiedScheduledAtText" | "verificationError">>> {
  await page.goto(`${blogUrl()}/manage/posts/`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2500);
  const normalizedTitle = normalizeTitle(title);
  const result = await page.evaluate((needle) => {
    const rows = Array.from(document.querySelectorAll("tr, li, .item_post, .list_post li, .post_item, article, div"));
    for (const row of rows) {
      const text = (row.textContent || "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      const normalized = text.toLowerCase().replace(/[^0-9a-z가-힣]/g, "");
      if (!normalized.includes(needle)) continue;
      const scheduled = /예약|발행예정|예약글/.test(text) ? text.slice(0, 160) : null;
      return { found: true, text: text.slice(0, 160), scheduled };
    }
    return { found: false, text: null, scheduled: null };
  }, normalizedTitle);
  return {
    verifiedInList: result.found,
    verifiedTitle: result.text,
    verifiedScheduledAtText: result.scheduled,
    verificationError: result.found ? null : "관리자 글 목록에서 제목을 찾지 못함",
  };
}

export function normalizeTitle(value: string): string {
  return value.toLowerCase().replace(/[^0-9a-z가-힣]/g, "");
}

async function dismissRestorePopup(page: Page) {
  // 티스토리: 임시저장 복원 확인 팝업. "취소"를 눌러 새 글로 시작.
  const cancel = page.locator("button:has-text('취소'), .btn_cancel, #restore-cancel").first();
  try {
    await cancel.waitFor({ state: "visible", timeout: 2500 });
    await cancel.click();
  } catch {
    // 팝업 없음 — 정상
  }
}

async function switchToHtmlMode(page: Page) {
  // 이미 HTML 모드(CodeMirror 노출)면 스킵.
  if (await page.locator(".CodeMirror").first().isVisible().catch(() => false)) return;

  try {
    // '기본모드' 버튼 클릭 → 메뉴 오픈.
    await clickFirst(page, SELECTORS.modeButton, "에디터 모드 버튼", 8000);
    await page.waitForTimeout(400);

    // HTML 항목은 페이지에 여러 벌(중복 id) 존재 → '보이는' 것을 클릭.
    // id 매칭 → 실패 시 텍스트 'HTML' 메뉴아이템으로 폴백.
    const htmlOption = page
      .locator(`${SELECTORS.htmlModeOption}, .mce-menu-item:has-text('HTML')`)
      .filter({ hasNot: page.locator(".mce-disabled") });
    const n = await htmlOption.count();
    let clicked = false;
    for (let i = 0; i < n; i++) {
      const item = htmlOption.nth(i);
      if (await item.isVisible().catch(() => false)) {
        await item.click({ timeout: 3000 });
        clicked = true;
        break;
      }
    }
    if (!clicked) {
      // 마지막 폴백: 정확히 'HTML' 텍스트(마크다운/기본모드 제외)인 보이는 항목
      const exact = page.getByText(/^HTML$/);
      const m = await exact.count();
      for (let i = 0; i < m; i++) {
        if (await exact.nth(i).isVisible().catch(() => false)) {
          await exact.nth(i).click({ timeout: 3000 });
          clicked = true;
          break;
        }
      }
      if (!clicked) throw new Error("'HTML 모드' 항목을 못 찾음 (메뉴 미오픈 가능)");
    }

    // 모드 전환 확인 native confirm은 page.on('dialog')가 수락. CodeMirror 등장 대기.
    await page.locator(".CodeMirror").first().waitFor({ state: "visible", timeout: 8000 });
  } catch (e) {
    throw new Error(`HTML 모드 전환 실패: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function injectHtml(page: Page, html: string) {
  // ⚠️ CodeMirror.setValue()는 origin이 "setValue"라 티스토리의 onChange 감지가
  //    "사용자 입력 아님"으로 무시 → 화면·textarea엔 값이 있어도 발행 모델은 빈 채로 남는다.
  //    해결: 실제 사용자 입력으로 인식되는 'paste' 이벤트로 주입한다 (origin "paste").
  await page.locator(".CodeMirror").first().click({ timeout: 5000 }).catch(() => {});

  const result = await page.evaluate((value) => {
    const cmEl = document.querySelector(".CodeMirror") as
      | (Element & {
          CodeMirror?: {
            getValue: () => string;
            setValue: (v: string) => void;
            focus: () => void;
            replaceRange: (
              text: string,
              from: { line: number; ch: number },
              to?: { line: number; ch: number },
              origin?: string
            ) => void;
            lineCount: () => number;
            getLine: (n: number) => string;
            save?: () => void;
          };
        })
      | null;
    const cm = cmEl?.CodeMirror;
    if (!cm) return { ok: false, reason: "CodeMirror 인스턴스 없음", len: 0, taLen: 0 };

    // 비우고 → 사용자 입력으로 인식되는 origin "+input"으로 전체 치환.
    cm.focus();
    const lastLine = cm.lineCount() - 1;
    cm.replaceRange(
      value,
      { line: 0, ch: 0 },
      { line: lastLine, ch: cm.getLine(lastLine).length },
      "+input"
    );
    cm.save?.();

    const ta = document.querySelector("#editor-tistory") as HTMLTextAreaElement | null;
    if (ta) {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        "value"
      )?.set;
      setter?.call(ta, cm.getValue());
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      ta.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return { ok: true, len: cm.getValue().length, taLen: ta ? ta.value.length : -1 };
  }, html);

  if (!result.ok) {
    // 폴백: 실제 키 입력(insertText) — 동기화 가장 확실하지만 느림.
    try {
      await page.locator(".CodeMirror").first().click({ timeout: 4000 });
      await page.keyboard.insertText(html);
    } catch {
      throw new Error(`[tistory] HTML 본문 주입 실패 (${result.reason ?? "CodeMirror 못 찾음"})`);
    }
  }

  // blur로 최종 onChange 확정
  await page.locator("#post-title-inp").click({ timeout: 3000 }).catch(() => {});
  console.log(`[tistory] 본문 주입 확인 — CM:${result.len}자 / textarea:${result.taLen}자`);
}

async function selectCategory(page: Page, category: string) {
  try {
    await clickFirst(page, SELECTORS.categoryButton, "카테고리 버튼", 5000);
    await page.locator(SELECTORS.categoryList).waitFor({ state: "visible", timeout: 4000 });

    // 저장된 카테고리는 "부모/자식" 형태일 수 있다 (예: "AI & LLM/프롬프트 엔지니어링").
    // 티스토리 드롭다운엔 부모("AI & LLM")와 자식("- 프롬프트 엔지니어링")이 별도 항목으로 있으므로
    // 실제 선택 대상은 마지막 경로 세그먼트(리프)다.
    //
    // 구분 기호가 앱과 티스토리에서 다를 수 있어 normalizeTopicName으로 흡수해 비교.
    const norm = normalizeTopicName;
    const leaf = category.split("/").pop() ?? category;
    const target = norm(leaf);
    const items = page.locator(SELECTORS.categoryItems);
    const n = await items.count();
    const texts: string[] = [];
    for (let i = 0; i < n; i++) texts.push((await items.nth(i).textContent()) ?? "");

    // 1순위: 리프 정규화 정확 일치
    let idx = texts.findIndex((t) => norm(t) === target);
    // 2순위: 전체 문자열(부모/자식) 정규화 정확 일치 — 슬래시 없는 단일 카테고리 대비
    if (idx < 0) {
      const full = norm(category);
      idx = texts.findIndex((t) => norm(t) === full);
    }
    if (idx >= 0) {
      await items.nth(idx).click();
      return;
    }
    console.warn(
      `[tistory] 카테고리 '${category}' (리프 norm: '${target}') 항목을 못 찾음 — 후보: [${texts
        .map((t) => norm(t))
        .filter(Boolean)
        .join(", ")}] — 미분류로 진행`
    );
    await page.keyboard.press("Escape").catch(() => {});
  } catch {
    console.warn(`[tistory] 카테고리 '${category}' 선택 실패 — 미분류로 진행`);
  }
}

async function addTags(page: Page, tags: string[]) {
  const input = page.locator(SELECTORS.tagInput).first();
  try {
    await input.waitFor({ state: "visible", timeout: 5000 });
    for (const tag of tags) {
      await input.fill(tag);
      await input.press("Enter");
      await page.waitForTimeout(150);
    }
  } catch {
    console.warn("[tistory] 태그 입력 실패 — 태그 없이 진행");
  }
}

// 본문 이미지 업로드 (기본모드에서 호출).
// 툴바 이미지 버튼 → '사진'(#attach-image) → filechooser로 파일 주입.
// 티스토리가 본문에 [##_Image|...] 플레이스홀더를 삽입한다.
export async function uploadBodyImage(page: Page, imagePath: string) {
  // 본문 에디터에 포커스 (커서를 본문에 둠)
  await page.locator("#editor-tistory_ifr").first().click({ timeout: 3000 }).catch(() => {});

    // 툴바가 여러 벌 중복 → 보이는 이미지 아이콘의 부모 button 클릭
  const icons = page.locator(SELECTORS.imageIcon);
  const n = await icons.count();
  let clicked = false;
  for (let i = 0; i < n; i++) {
    const icon = icons.nth(i);
    if (await icon.isVisible().catch(() => false)) {
      await icon.locator("xpath=ancestor-or-self::button[1]").first().click({ timeout: 3000 });
      clicked = true;
      break;
    }
  }
  if (!clicked) throw new Error("이미지 버튼(보이는 것) 못 찾음");
  await page.waitForTimeout(700);

    // 배너의 보이는 '사진'(#attach-image) 클릭 + filechooser 대기
  const attach = page.locator(SELECTORS.attachImage);
  const ac = await attach.count();
  let attachTarget = attach.first();
  for (let i = 0; i < ac; i++) {
    if (await attach.nth(i).isVisible().catch(() => false)) {
      attachTarget = attach.nth(i);
      break;
    }
  }
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser", { timeout: 6000 }).catch(() => null),
    attachTarget.click({ timeout: 4000 }),
  ]);
  if (!chooser) throw new Error("파일 선택창(filechooser)이 뜨지 않음");
  await chooser.setFiles(imagePath);

  // CDN 업로드 + 본문 삽입 대기
  await page.waitForTimeout(6000);
}

// HTML 모드(CodeMirror)에서 [##_Image|...] 플레이스홀더를 모두 추출.
// 업로드한 순서대로 본문에 삽입되므로 반환 순서 = 업로드 순서다.
async function extractImagePlaceholders(page: Page): Promise<string[]> {
  const body = await page.evaluate(`(() => {
    var cmEl = document.querySelector(".CodeMirror");
    if (cmEl && cmEl.CodeMirror) return cmEl.CodeMirror.getValue();
    var ta = document.querySelector("#editor-tistory");
    return ta ? ta.value : "";
  })()`);
  return String(body).match(/\[##_Image\|[\s\S]*?_##\]/g) ?? [];
}

// 이미지 플레이스홀더의 JSON 옵션에 alt 텍스트를 주입.
// 신형 에디터 플레이스홀더는 `[##_Image|kage@...|CDM|1.3|{...옵션 JSON...}_##]` 형태로,
// 옵션에 alt를 넣으면 발행 시 <img alt="...">로 렌더된다 (이미지 검색·접근성).
// JSON 옵션 세그먼트가 없거나 파싱 불가하면 원본을 그대로 반환한다 (발행 안전 우선).
export function withImageAlt(placeholder: string, alt: string | null | undefined): string {
  if (!alt || !alt.trim()) return placeholder;
  const m = placeholder.match(/^(\[##_Image\|.+\|)(\{[\s\S]*\})(_##\])$/);
  if (!m) return placeholder;
  try {
    const opts = JSON.parse(m[2]) as Record<string, unknown>;
    if (!opts.alt) opts.alt = alt.trim().slice(0, 120);
    return m[1] + JSON.stringify(opts) + m[3];
  } catch {
    return placeholder;
  }
}

// 본문 HTML의 첫 문단(써머리) 다음에 이미지 플레이스홀더를 삽입.
// 티스토리는 플레이스홀더가 자체 <p> 블록으로 한 줄에 있어야 발행 시 이미지로 변환한다.
export function insertImageAfterSummary(html: string, placeholder: string): string {
  const block = `<p>${placeholder}</p>`;
  // 첫 번째 닫는 </p> 다음에 삽입 (첫 문단 = 도입부 써머리로 간주)
  const idx = html.search(/<\/p>/i);
  if (idx >= 0) {
    const cut = idx + "</p>".length;
    return html.slice(0, cut) + "\n" + block + "\n" + html.slice(cut);
  }
  // <p>가 없으면 맨 앞에 삽입
  return block + "\n" + html;
}

// 본문 이미지를 H2 경계에 분산 삽입.
//
// 대표 이미지(첫 번째)는 첫 문단 뒤에 — 티스토리가 본문 첫 이미지를 대표 이미지로
// 자동 지정하기 때문에 위치가 고정이다. 나머지는 H2 섹션 사이에 균등 분배해서
// 4,000~6,000자 글이 글덩어리로 보이지 않게 한다.
//
// 본문 이미지가 없으면(생성 실패) 대표 이미지만 넣고 조용히 넘어간다 — 발행을 막지 않는다.
export function insertImagesIntoBody(
  html: string,
  primary: string,
  bodyPlaceholders: string[]
): string {
  const withPrimary = insertImageAfterSummary(html, primary);
  if (bodyPlaceholders.length === 0) return withPrimary;

  // 대표 이미지 삽입 지점 이후의 H2 시작 위치만 후보로 삼는다.
  const h2Offsets: number[] = [];
  const re = /<h2[\s>]/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(withPrimary)) !== null) h2Offsets.push(match.index);

  // 첫 H2 앞에는 이미 대표 이미지가 있으므로 두 번째 H2부터 후보로 쓴다.
  const candidates = h2Offsets.slice(1);
  if (candidates.length === 0) return withPrimary;

  const used = bodyPlaceholders.slice(0, candidates.length);
  // 후보 H2를 균등 간격으로 골라 삽입 지점을 정한다.
  const step = candidates.length / used.length;
  const targets = used.map((placeholder, index) => ({
    offset: candidates[Math.min(candidates.length - 1, Math.floor(index * step))],
    placeholder,
  }));

  // 뒤에서부터 삽입해야 앞선 offset이 밀리지 않는다.
  let result = withPrimary;
  for (const target of [...targets].reverse()) {
    result =
      result.slice(0, target.offset) +
      `<p>${target.placeholder}</p>\n` +
      result.slice(target.offset);
  }
  return result;
}

// 발행 직전 이미지 마크업 검증.
//
// 대표 이미지는 필수이고, 모든 플레이스홀더는 alt를 가져야 한다 (이미지 검색·접근성).
// 본문 이미지 장수는 생성 결과에 따라 달라지므로 개수를 고정하지 않고 상한만 둔다.
const MAX_BODY_IMAGES = 8;

export function assertRequiredImageMarkup(html: string): void {
  const placeholders = html.match(/\[##_Image\|[\s\S]*?_##\]/g) ?? [];
  if (placeholders.length < 1) {
    throw new Error("대표 이미지 플레이스홀더가 없습니다.");
  }
  if (placeholders.length > MAX_BODY_IMAGES) {
    throw new Error(
      `이미지 플레이스홀더가 너무 많습니다: ${placeholders.length} (상한 ${MAX_BODY_IMAGES})`
    );
  }
  placeholders.forEach((placeholder, index) => {
    const label = index === 0 ? "대표 이미지" : `본문 이미지 ${index}`;
    const match = placeholder.match(/\|(\{[\s\S]*\})_##\]$/);
    if (!match) throw new Error(`${label} 옵션을 확인할 수 없습니다.`);
    try {
      const options = JSON.parse(match[1]) as { alt?: unknown };
      if (typeof options.alt !== "string" || !options.alt.trim()) {
        throw new Error(`${label} alt가 비어 있습니다.`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.endsWith("alt가 비어 있습니다.")) throw error;
      throw new Error(`${label} 옵션을 파싱할 수 없습니다.`);
    }
  });
}

// 홈주제 선택: dl#home_subject 드롭다운 버튼 클릭 → 옵션 메뉴에서 항목 클릭.
// 구분 기호·공백 차이를 흡수하기 위해 카테고리와 동일한 정규화 매칭 사용.
async function selectHomeTopic(page: Page, topic: string) {
  try {
    await clickFirst(page, SELECTORS.homeTopicButton, "홈주제 버튼", 5000);
    await page.waitForTimeout(600);

    const norm = normalizeTopicName;
    const target = norm(topic);

    // 열린 드롭다운 항목 — 티스토리 홈주제는 .mce-menu-item으로 렌더된다.
    // 일부 항목은 부모 카테고리("여행·맛집" 등 클릭 불가)이므로 텍스트 정확 일치만 클릭.
    // :visible로 현재 열린 메뉴만 대상으로 한다.
    let items = page.locator(".mce-menu-item:visible");
    let n = await items.count();
    // 혹시 .mce-menu-item이 아니면 더 넓게 (보이는 작은 div 항목)
    if (n === 0) {
      items = page.locator(
        ".mce-floatpanel:visible *:visible, [aria-expanded] ~ * .mce-menu-item"
      );
      n = await items.count();
    }
    for (let i = 0; i < n; i++) {
      const text = (await items.nth(i).textContent()) ?? "";
      if (norm(text) === target) {
        await items.nth(i).click({ timeout: 3000 });
        return;
      }
    }
    console.warn(`[tistory] 홈주제 '${topic}' (norm: '${target}') 항목을 못 찾음 — 미선택으로 진행`);
    await page.keyboard.press("Escape").catch(() => {});
  } catch {
    console.warn(`[tistory] 홈주제 '${topic}' 선택 실패 — 미선택으로 진행`);
  }
}

async function setReservation(page: Page, scheduledAt: Date) {
  // '예약' 토글 버튼 클릭 → 날짜/시간 위젯 노출.
  await clickFirst(page, SELECTORS.dateReserveButton, "예약 토글");
  await page.waitForTimeout(800);
  await fillReservationDateTime(page, scheduledAt);
}

// 예약 날짜/시간 입력.
// 구조 (2026-06 검증): 시 = input#dateHour(number), 분 = input#dateMinute(number),
// 날짜 = div.box_date (캘린더 위젯; value 속성 없음 → 클릭해 달력에서 날짜 선택).
async function fillReservationDateTime(page: Page, d: Date) {
  const layer = page.locator(SELECTORS.publishLayer);

  // 1) 날짜 먼저 — 캘린더 클릭이 시/분을 기본값으로 리셋하므로 날짜를 먼저 확정.
  await pickCalendarDate(page, layer, d);
  await page.waitForTimeout(400);

  // 2) 시/분 — 날짜 확정 후 입력해야 덮어쓰이지 않는다.
  await setNumberInput(layer.locator("#dateHour"), d.getHours());
  await setNumberInput(layer.locator("#dateMinute"), d.getMinutes());

  // 3) 검증 — 실제 반영값 확인. 어긋나면 한 번 더 시도.
  const hourOk = (await layer.locator("#dateHour").inputValue().catch(() => "")) === String(d.getHours());
  const minOk = (await layer.locator("#dateMinute").inputValue().catch(() => "")) === String(d.getMinutes());
  if (!hourOk) await setNumberInput(layer.locator("#dateHour"), d.getHours());
  if (!minOk) await setNumberInput(layer.locator("#dateMinute"), d.getMinutes());
}

// React 제어 number input — fill만으론 상태가 안 박혀, native value setter로 직접 설정 후 이벤트 발화.
async function setNumberInput(loc: import("playwright").Locator, value: number) {
  try {
    const input = loc.first();
    await input.waitFor({ state: "visible", timeout: 4000 });
    // 기존값 비우고
    await input.fill("");
    // native setter로 값 주입 → React onChange 인식
    await input.evaluate((el, v) => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value"
      )?.set;
      setter?.call(el, String(v));
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }, value);
    await input.blur().catch(() => {});
  } catch {
    console.warn("[tistory] 예약 시/분 입력 실패");
  }
}

// box_date 위젯: 클릭하면 div.box_calendar 달력 팝업이 뜬다.
// 헤더("YYYY년 M월")를 읽어 목표 월까지 btn_next로 이동 후 button.btn_day 클릭.
// (예약 시각은 항상 내일 이후 → 과거로 갈 일 없음. 안전상 prev도 지원.)
async function pickCalendarDate(page: Page, layer: import("playwright").Locator, d: Date) {
  const targetYear = d.getFullYear();
  const targetMonth = d.getMonth() + 1; // 1-12
  const targetDay = d.getDate();

  try {
    await layer.locator(".box_date").first().click({ timeout: 4000 });
    const cal = page.locator(".box_calendar").first();
    await cal.waitFor({ state: "visible", timeout: 4000 });

    // 헤더의 "YYYY년 M월"을 읽어 목표 월까지 이동 (최대 24개월 안전 가드).
    for (let i = 0; i < 24; i++) {
      const header = (await cal.textContent().catch(() => "")) ?? "";
      const m = header.match(/(\d{4})\s*년\s*(\d{1,2})\s*월/);
      if (!m) break;
      const diff = (targetYear - Number(m[1])) * 12 + (targetMonth - Number(m[2]));
      if (diff === 0) break;
      const btn = diff > 0 ? cal.locator("button.btn_next") : cal.locator("button.btn_prev");
      await btn.click({ timeout: 3000 });
      await page.waitForTimeout(300);
    }

    // 목표 일자 버튼 클릭 (텍스트 정확히 일치).
    const dayBtn = cal
      .locator("button.btn_day")
      .filter({ hasText: new RegExp(`^${targetDay}$`) })
      .first();
    await dayBtn.click({ timeout: 3000 });
    await page.waitForTimeout(300);
  } catch {
    console.warn(
      `[tistory] 예약 날짜(${targetYear}-${targetMonth}-${targetDay}) 캘린더 선택 실패 — 달력 위젯 셀렉터 확인 필요`
    );
  }
}

// HTML 모드(CodeMirror)에서 현재 본문 전체를 읽는다.
async function readHtmlBody(page: Page): Promise<string> {
  const body = await page.evaluate(`(() => {
    var cmEl = document.querySelector(".CodeMirror");
    if (cmEl && cmEl.CodeMirror) return cmEl.CodeMirror.getValue();
    var ta = document.querySelector("#editor-tistory");
    return ta ? ta.value : "";
  })()`);
  return String(body ?? "");
}

/**
 * 기존 발행 글의 "제목·도입부(메타 추출부)만" 수정한다.
 * 본문 전체와 이미지는 보존하며, 첫 텍스트 문단만 newIntro로 교체한다.
 * 이미지 손실·본문 급감 시 저장하지 않고 throw (안전장치).
 *
 * 셀렉터는 발행 함수와 동일한 SELECTORS 블록을 재사용한다.
 */
export async function editPostTitleAndIntro(params: EditPostParams): Promise<EditPostResult> {
  return withTistoryEditor(
    {
      url: SELECTORS.editPostUrl(params.postId),
      tag: `[tistory:edit#${params.postId}]`,
      diagnosticsTitle: `edit-${params.postId}`,
      // 기존 글 수정 시에는 '이어서 작성하시겠습니까' 류 팝업에서 '확인'(이어 작성)을 눌러야
      // 원본 내용이 로드된다. 취소를 누르면 빈 글이 된다.
      restorePopup: "confirm",
      onProgress: params.onProgress,
      signal: params.signal,
    },
    async ({ page, step, setStep }) => {
      return runEditTitleAndIntro(page, step, setStep, params);
    }
  );
}

async function runEditTitleAndIntro(
  page: Page,
  step: EditorSessionContext["step"],
  setStep: EditorSessionContext["setStep"],
  params: EditPostParams
): Promise<EditPostResult> {
    setStep("HTML 모드 전환");
    step("HTML 모드 전환...", 25, "본문 읽는 중");
    await switchToHtmlMode(page);
    await page.waitForTimeout(800);

    setStep("본문 읽기");
    const bodyBefore = await readHtmlBody(page);
    if (bodyBefore.trim().length < 50) {
      throw new Error(
        `본문을 읽지 못했습니다(${bodyBefore.length}자). 글이 로드되지 않았거나 복원 팝업 처리 실패.`
      );
    }
    const imagesBefore = countBodyImages(bodyBefore);
    step(`본문 로드됨: ${bodyBefore.length}자 / 이미지 ${imagesBefore}개`);

    // 제목 입력 (항상 교체)
    setStep("제목 입력");
    step("새 제목 입력...", 45, "제목 변경");
    await fillFirst(page, SELECTORS.titleInput, params.newTitle, "제목");

    // 도입부 교체 (요청 시에만)
    let introReplaced = false;
    let bodyAfter = bodyBefore;
    let imagesAfter = imagesBefore;
    if (params.newIntro && params.newIntro.trim()) {
      setStep("도입부 교체");
      step("도입부 문단 교체...", 60, "도입부 변경");
      const result = replaceIntroParagraph(bodyBefore, params.newIntro);
      bodyAfter = result.body;
      imagesAfter = result.imagesAfter;
      introReplaced = result.replaced;
      if (!introReplaced) {
        step("⚠️ 교체할 도입부 문단을 찾지 못함 — 제목만 변경하고 본문은 그대로 둡니다.");
      }
    }

    // 안전장치: 이미지 손실·본문 급감 시 저장 중단
    const violations = editSafetyViolations({
      bodyBefore,
      bodyAfter,
      imagesBefore,
      imagesAfter,
    });
    if (violations.length > 0) {
      throw new Error(`안전장치 발동 — 저장 취소: ${violations.join(" / ")}`);
    }

    // 본문이 바뀐 경우에만 주입 (제목만 변경 시 본문 재주입 불필요)
    if (introReplaced && bodyAfter !== bodyBefore) {
      setStep("본문 주입");
      step("수정된 본문 주입...", 72, "본문 적용");
      await injectHtml(page, bodyAfter);
      await page.waitForTimeout(500);
    }

    // 발행(저장) 레이어 — 기존 글 수정도 동일하게 '완료' → '공개 발행' 흐름.
    setStep("발행 레이어 열기");
    step("저장 레이어 열기...", 82, "저장 준비");
    await clickFirst(page, SELECTORS.publishLayerButton, "발행 레이어 열기");
    await page.locator(SELECTORS.publishLayer).waitFor({ state: "visible", timeout: 8000 });

    setStep("최종 저장 클릭");
    step("최종 저장(수정 발행) 클릭...", 95, "저장 중");
    params.signal?.throwIfAborted();
    params.onSubmissionStart?.();
    await clickFirst(page, SELECTORS.finalPublishButton, "최종 저장");
    await page.waitForTimeout(2500);

    const url = page.url();
    const layer = page.locator(SELECTORS.publishLayer);
    const layerStillOpen = await layer.isVisible().catch(() => false);
    const leftEditor = !/\/manage\/newpost/.test(url);
    step(`저장 후 → URL:'${url}' 레이어열림:${layerStillOpen}`);

    if (!leftEditor && layerStillOpen) {
      if (HEADFUL) {
        step("⚠️ 저장이 완료되지 않은 것으로 보입니다. 20초간 화면을 열어둡니다.");
        await page.waitForTimeout(20000);
      }
      throw new Error("수정 미완료 — 저장 레이어가 닫히지 않음. 셀렉터/입력값 확인 필요");
    }

    const bodyAfterLen = bodyAfter.length;
    step(`완료. 결과 URL: ${url}`);
    return {
      url: /tistory\.com\/\d+/.test(url) ? url : undefined,
      introReplaced,
      imagesBefore,
      imagesAfter,
      bodyLenBefore: bodyBefore.length,
      bodyLenAfter: bodyAfterLen,
    };
}


// 기존 글 수정 시 '이어서 작성' 팝업 처리.
// 신규 글의 dismissRestorePopup은 '취소'를 눌러 새 글로 시작하지만,
// 수정 모드에서는 원본을 로드해야 하므로 '확인'(이어 작성)을 누른다. 팝업이 없으면 그냥 통과.
async function confirmRestoreForEdit(page: Page) {
  const confirm = page
    .locator("button:has-text('확인'), .btn_ok, #restore-confirm, button:has-text('이어')")
    .first();
  try {
    await confirm.waitFor({ state: "visible", timeout: 2500 });
    await confirm.click();
    await page.waitForTimeout(500);
  } catch {
    // 팝업 없음 — 정상 (티스토리가 자동으로 원본을 로드한 경우)
  }
}
