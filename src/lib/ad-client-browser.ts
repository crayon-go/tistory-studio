import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page, Response } from "playwright";
import { correctAdClient, repairImageAltQuotes } from "./ad-client-correction";
import { blogUrl } from "./blog-url";

export interface AdClientEditorState {
  body: string;
  title: string;
  // Exact tag-control text, including existing chips, rather than guessed tag selectors.
  tags: { text: string; pending: string };
  category: { text: string; value: string | null };
}

export interface AdClientEditorSnapshot extends Omit<AdClientEditorState, "body"> {
  postId: number;
  editorUrl: string;
  bodyBefore: string;
  bodyAfter: string;
  bodyHashBefore: string;
  bodyHashAfter: string;
  replacements: number;
}

export interface AdClientSubmissionResponse {
  status: number | null;
  success: boolean | null;
}

export interface CorrectPublishedPostParams {
  postId: number;
  expectedTitle?: string;
  headful?: boolean;
  signal?: AbortSignal;
  beforeWrite: (snapshot: AdClientEditorSnapshot) => Promise<void>;
  onSubmissionStart: () => void;
  onRequestDispatch?: () => void;
  onProgress?: (label: string, pct: number) => void;
  diagnosticsDir?: string;
  // Also strip quotes from image placeholder alts that break the public img tag.
  repairImageAlt?: boolean;
}

export interface CorrectPublishedPostResult {
  // This means an editor delta, NOT verification of the public post.
  changed: boolean;
  replacements: number;
  bodyHashBefore: string;
  bodyHashAfter: string;
  submissionStarted: boolean;
  saveResult: "not-submitted" | "http-success" | "inconclusive";
  submissionResponse: AdClientSubmissionResponse;
}

export class AdClientBrowserError extends Error {
  readonly saveResult: "not-submitted" | "inconclusive";
  requestDispatched = false;

  constructor(
    message: string,
    readonly step: string,
    readonly submissionStarted: boolean,
    readonly submissionResponse: AdClientSubmissionResponse,
    readonly screenshotPath: string | null = null,
  ) {
    super(message);
    this.name = "AdClientBrowserError";
    this.saveResult = submissionStarted ? "inconclusive" : "not-submitted";
  }
}

/** Pure plan; never normalizes editor HTML or title text. */
export function planAdClientCorrection(
  state: AdClientEditorState,
  postId: number,
  editorUrl: string,
  expectedTitle?: string,
  options: { repairImageAlt?: boolean } = {},
): AdClientEditorSnapshot {
  if (!Number.isSafeInteger(postId) || postId <= 0) throw new Error("Invalid post ID.");
  const url = new URL(editorUrl);
  if (url.pathname !== `/manage/newpost/${postId}` || url.search || url.hash) {
    throw new Error("Unexpected editor URL.");
  }
  if (!state.title.trim() || (expectedTitle !== undefined && state.title !== expectedTitle)) {
    throw new Error("Editor title does not match the expected published title.");
  }
  if (!state.body.trim()) throw new Error("Empty canonical editor body.");
  if (state.tags.pending !== "") throw new Error("Uncommitted tag input; refusing to save.");
  const repair = options.repairImageAlt ? repairImageAltQuotes(state.body) : null;
  if (repair && !repair.repaired) throw new Error("No image alt needed repair.");
  const correction = correctAdClient(repair?.html ?? state.body);
  if (!correction.ok) throw new Error("Canonical editor body failed correction validation.");
  return {
    postId, editorUrl, title: state.title,
    tags: { ...state.tags }, category: { ...state.category },
    bodyBefore: state.body, bodyAfter: correction.html,
    bodyHashBefore: createHash("sha256").update(state.body).digest("hex"),
    bodyHashAfter: createHash("sha256").update(correction.html).digest("hex"),
    replacements: correction.replacements,
  };
}

export function assertAdClientReadback(
  state: AdClientEditorState,
  snapshot: AdClientEditorSnapshot,
  phase: "before" | "after",
): void {
  if (state.body !== (phase === "before" ? snapshot.bodyBefore : snapshot.bodyAfter) ||
      state.title !== snapshot.title || state.tags.text !== snapshot.tags.text ||
      state.tags.pending !== snapshot.tags.pending ||
      state.category.text !== snapshot.category.text || state.category.value !== snapshot.category.value) {
    throw new Error("Exact editor body or metadata readback mismatch.");
  }
}

/**
 * Basic-mode posts lose `<ins>` ads when the editor converts them to HTML mode, but the
 * loaded source still has them. The write replaces the whole editor body with the corrected
 * source, so a lossy conversion is tolerated only when it was an explicit switch and removed
 * ads rather than adding them. Without a switch both views must agree exactly.
 */
export function assertModeConversionSafe(
  converted: AdClientEditorSnapshot,
  source: AdClientEditorSnapshot,
  switched: boolean,
): void {
  if (!switched) {
    if (converted.replacements !== source.replacements) throw new Error("Mode conversion changed the target advertisement count.");
    return;
  }
  if (converted.replacements > source.replacements) throw new Error("Mode conversion added target advertisements.");
}

/** Only the explicit HTML-mode warning, and only during that action, may be accepted. */
export function isAllowedHtmlModeDialog(type: string, message: string, switching: boolean): boolean {
  const text = message.replace(/\s+/g, " ").trim();
  return switching && type === "confirm" &&
    /^(?:HTML 모드로 변경하시겠습니까\?|HTML 모드로 전환하시겠습니까\?|작성 모드를 변경하시겠습니까\? 모드를 변경하면 작성 중인 내용이 변경될 수 있습니다\.|작성 모드를 변경하시겠습니까\? 현재 서식이 유지되지 않을 수 있습니다\.)$/.test(text);
}

/** Unknown request shapes must not be dispatched as an edit of an existing post. */
export function isMatchingPostRequest(body: unknown, postId: number): boolean {
  if (!Number.isSafeInteger(postId) || postId <= 0) return false;
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const record = body as Record<string, unknown>;
  const ids = [record.id, record.postId].filter((value) => value !== undefined);
  return ids.length > 0 && ids.every((value) => value === postId || value === String(postId));
}

/** HTTP 2xx alone, redirects, and undocumented JSON fields are not success. */
export function summarizeAdClientResponse(status: number | null, body: unknown): AdClientSubmissionResponse {
  const success = body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>).success : undefined;
  return { status, success: typeof success === "boolean" ? success : null };
}

interface PublishSettings {
  visibility: { id: string; value: string }[];
  dateButtons: { text: string; selected: boolean }[];
  date: string | null;
  hour: string | null;
  minute: string | null;
}

export function assertPublicCurrentSettings(settings: PublishSettings): void {
  const selected = settings.dateButtons.filter((button) => button.selected);
  if (settings.visibility.length !== 1 ||
      !["radio20", "open20"].includes(settings.visibility[0].id) ||
      settings.visibility[0].value !== "20" ||
      selected.length !== 1 || !(selected[0].text === "현재" || /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(selected[0].text))) {
    throw new Error("Expected an already-public post retaining its original publication date or current date mode.");
  }
}

async function readEditor(page: Page): Promise<AdClientEditorState> {
  return page.evaluate(() => {
    const editors = [...document.querySelectorAll(".CodeMirror")].filter((el) => el.getClientRects().length);
    const cm = (editors[0] as Element & { CodeMirror?: { getValue(): string } })?.CodeMirror;
    const title = document.querySelector<HTMLInputElement>("#post-title-inp");
    const tags = document.querySelector<HTMLInputElement>("#tagText");
    const tagContainer = document.querySelector(".editor_tag");
    const category = document.querySelector<HTMLElement>("#category-btn");
    if (editors.length !== 1 || !cm || !title || !tagContainer || !category) {
      throw new Error("Canonical editor or metadata controls unavailable.");
    }
    return {
      body: cm.getValue(), title: title.value,
      tags: { text: tagContainer.textContent ?? "", pending: tags?.value ?? "" },
      category: { text: category.textContent ?? "", value: category.getAttribute("data-value") },
    };
  });
}

async function readPublishSettings(page: Page): Promise<PublishSettings> {
  const settings = await page.locator(".editor_layer:visible").evaluate((layer) => ({
    visibility: [...layer.querySelectorAll<HTMLInputElement>('input[name="basicSet"]:checked')]
      .map((input) => ({ id: input.id, value: input.value })),
    dateButtons: [...layer.querySelectorAll("button.btn_date")]
      .map((button) => ({ text: button.textContent?.trim() ?? "", selected: button.classList.contains("on") })),
    date: layer.querySelector(".box_date")?.textContent ?? null,
    hour: layer.querySelector<HTMLInputElement>("#dateHour")?.value ?? null,
    minute: layer.querySelector<HTMLInputElement>("#dateMinute")?.value ?? null,
  }));
  assertPublicCurrentSettings(settings);
  return settings;
}

/**
 * Isolated normal-browser correction. No login, stealth, public verification, retries,
 * scheduling changes, or module-load browser/session activity. The caller owns the
 * public backup, durable lease/journal and subsequent anonymous public verification.
 */
export async function correctPublishedPost(params: CorrectPublishedPostParams): Promise<CorrectPublishedPostResult> {
  if (!Number.isSafeInteger(params.postId) || params.postId <= 0) throw new Error("Invalid post ID.");
  if (typeof params.beforeWrite !== "function" || typeof params.onSubmissionStart !== "function") {
    throw new Error("Backup and synchronous submission callbacks are required.");
  }
  params.signal?.throwIfAborted();
  const base = new URL(blogUrl());
  if (base.protocol !== "https:" || base.username || base.password ||
      base.pathname !== "/" || base.search || base.hash) throw new Error("Invalid blog origin.");
  const editorUrl = `${base.origin}/manage/newpost/${params.postId}`;
  const headful = params.headful ?? true;
  let browser: Browser | undefined;
  let page: Page | undefined;
  let step = "open-editor";
  let switching = false;
  let fault: string | null = null;
  let submissionStarted = false;
  let requestDispatched = false;
  let submissionGuard: (() => Promise<void>) | undefined;
  let expectedRequest: { content: string; title: string } | undefined;
  let submissionResponse: AdClientSubmissionResponse = { status: null, success: null };
  const responses: Response[] = [];
  const onAbort = () => { void browser?.close().catch(() => {}); };
  const check = () => {
    params.signal?.throwIfAborted();
    if (fault) throw new Error(fault);
  };
  params.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    // tistory-session imports db.ts, which creates a directory at module load.
    const [{ chromium }, { sessionPath }] = await Promise.all([import("playwright"), import("./tistory-session")]);
    check();
    browser = await chromium.launch({ headless: !headful });
    check();
    const context = await browser.newContext({ storageState: sessionPath(), serviceWorkers: "block" });
    check();
    // Prevent autosaved drafts and accidental new-post submissions. Never synthesize a save request.
    await context.route("**/manage/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (["GET", "HEAD", "OPTIONS"].includes(request.method())) return route.continue();
      if (/^\/manage\/drafts(?:\/|$)/.test(url.pathname)) return route.abort("blockedbyclient");
      // Normal CAPTCHA widget acquisition is allowed, never synthesized or bypassed.
      if (url.origin === base.origin && url.pathname === "/manage/dkaptcha/widgetId" && submissionStarted) return route.continue();
      let body: unknown;
      try { body = request.postDataJSON(); } catch { /* Unknown bodies fail closed. */ }
      if (url.origin === base.origin && url.pathname === `/manage/post/${params.postId}.json` &&
           request.method() === "PUT" && submissionStarted && !fault && !params.signal?.aborted &&
           isMatchingPostRequest(body, params.postId) && submissionGuard) {
         try {
           const payload = body as Record<string, unknown>;
           if (!expectedRequest || payload.content !== expectedRequest.content || payload.title !== expectedRequest.title) {
             throw new Error("Actual save payload differs from the backed-up correction plan.");
           }
          // Recheck even human submissions after CAPTCHA; never allow changed settings/body.
          await submissionGuard();
          check();
          params.onRequestDispatch?.();
          requestDispatched = true;
          return await route.continue();
        } catch {
          fault = "Save request blocked because editor identity, body, or settings changed.";
          return route.abort("blockedbyclient");
        }
      }
      fault = `Unexpected management write blocked: ${request.method()} ${url.pathname}; fields: ${body && typeof body === "object" ? Object.keys(body).join(",") : "unknown"}`;
      await route.abort("blockedbyclient");
    });
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("dialog", (dialog) => {
      if (isAllowedHtmlModeDialog(dialog.type(), dialog.message(), switching)) {
        void dialog.accept().catch(() => { fault = "HTML mode confirmation failed."; });
      } else {
        // Keep an earlier fault (e.g. a blocked write) — the dialog is usually its consequence.
        // Record the dialog type only; dialog text is never exposed.
        fault ??= `Unexpected ${dialog.type()} dialog dismissed; unknown drafts are never restored.`;
        void dialog.dismiss().catch(() => {}).finally(() => { void browser?.close().catch(() => {}); });
      }
    });
    const guard = async () => {
      check();
      if (page!.url() !== editorUrl) throw new Error("Unexpected editor URL or login redirect.");
      const blocked = await page!.evaluate(() => {
        return [...document.querySelectorAll("#restore-confirm, #restore-cancel")]
          .some(el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden") ||
          [...document.querySelectorAll('[role="dialog"], .ReactModal__Content, .mce-window, .layer_popup, .editor_layer')]
          .some((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden" && /복원|이어서|이어 쓰|임시\s*저장|불러오/.test(el.textContent ?? "")) ||
          [...document.querySelectorAll("button, .btn_ok")]
            .some((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden" && /^(확인|이어서 작성|이어쓰기)$/.test(el.textContent?.trim() ?? ""));
      });
      if (blocked) throw new Error("Restore or unknown confirmation popup detected; refusing to continue.");
      check();
    };
    params.onProgress?.("Opening existing post in normal Chromium", 5);
    const navigation = await page.goto(editorUrl, { waitUntil: "load", timeout: 30_000 });
    if (!navigation?.ok()) throw new Error("Editor navigation failed.");
    await guard();
    await page.locator("#post-title-inp").waitFor({ state: "visible" });
    // Let delayed restore UI mount before any mode switch or body mutation.
    await page.waitForTimeout(2_000);
    await guard();
    // The backing HTML textarea retains the loaded source; basic-mode CodeMirror
    // content has already been normalized. Preserve that source, not the conversion.
    const canonicalOriginal = await page.evaluate(() => {
      const editors = [...document.querySelectorAll(".CodeMirror")].filter(el =>
        (el as Element & { CodeMirror?: { getOption(key: string): string } }).CodeMirror?.getOption("mode") === "htmlmixed");
      if (editors.length !== 1) throw new Error("Unique HTML source editor unavailable.");
      const source = editors[0].parentElement?.querySelector<HTMLTextAreaElement>(":scope > textarea");
      if (!source?.value.trim()) throw new Error("Loaded canonical HTML source unavailable.");
      return source.value;
    });
    step = "read-canonical-body";
    const switched = !(await page.locator(".CodeMirror:visible").count());
    if (switched) {
      await page.locator("#editor-mode-layer-btn-open").click();
      await guard();
      switching = true;
      try {
        await page.locator("#editor-mode-html:visible, #editor-mode-html-tistory:visible").click();
        await page.locator(".CodeMirror:visible").waitFor({ state: "visible" });
      } finally { switching = false; }
    }
    await guard();
    const original = await readEditor(page);
    const baseline = planAdClientCorrection(original, params.postId, editorUrl, params.expectedTitle);
    const snapshot = planAdClientCorrection({ ...original, body: canonicalOriginal }, params.postId, editorUrl, params.expectedTitle,
      { repairImageAlt: params.repairImageAlt });
    assertModeConversionSafe(baseline, snapshot, switched);
    // Require unchanged canonical content across a quiet interval, not just a populated editor.
    await page.waitForTimeout(1_000);
    await guard();
    assertAdClientReadback(await readEditor(page), baseline, "before");
    const result = (saveResult: CorrectPublishedPostResult["saveResult"]): CorrectPublishedPostResult => ({
      changed: snapshot.bodyAfter !== snapshot.bodyBefore, replacements: snapshot.replacements,
      bodyHashBefore: snapshot.bodyHashBefore, bodyHashAfter: snapshot.bodyHashAfter,
      submissionStarted, saveResult, submissionResponse: { ...submissionResponse },
    });
    // An alt-only repair has zero ad replacements but still a body delta.
    if (snapshot.bodyAfter === snapshot.bodyBefore) return result("not-submitted");

    step = "backup-before-write";
    params.onProgress?.("Backing up exact editor body and metadata before writing", 35);
    // Callback ownership must not allow it to mutate our trusted plan.
    await params.beforeWrite(structuredClone(snapshot));
    await guard();
    assertAdClientReadback(await readEditor(page), baseline, "before");
    check();
    step = "replace-body";
    await page.locator(".CodeMirror:visible").evaluate((el, plan) => {
      const cm = (el as Element & { CodeMirror?: {
        getValue(): string;
        lineCount(): number;
        getLine(line: number): string;
        replaceRange(text: string, from: { line: number; ch: number }, to: { line: number; ch: number }, origin: string): void;
      } }).CodeMirror;
      if (!cm || cm.getValue() !== plan.bodyBefore) throw new Error("Canonical body changed before replacement.");
      const line = cm.lineCount() - 1;
      cm.replaceRange(plan.bodyAfter, { line: 0, ch: 0 }, { line, ch: cm.getLine(line).length }, "+input");
      if (cm.getValue() !== plan.bodyAfter) throw new Error("CodeMirror exact readback failed.");
    }, { bodyBefore: baseline.bodyBefore, bodyAfter: snapshot.bodyAfter });
    await guard();
    assertAdClientReadback(await readEditor(page), snapshot, "after");
    await page.waitForTimeout(500);
    await guard();
    assertAdClientReadback(await readEditor(page), snapshot, "after");

    step = "preserve-publish-settings";
    await page.locator("#publish-layer-btn").click();
    await page.locator(".editor_layer:visible").waitFor({ state: "visible" });
    await guard();
    const settings = await readPublishSettings(page);
    const button = page.locator("#publish-btn");
    await button.click({ trial: true });
    await guard();
    assertAdClientReadback(await readEditor(page), snapshot, "after");
    if (JSON.stringify(await readPublishSettings(page)) !== JSON.stringify(settings)) {
      throw new Error("Publish settings changed before submission.");
    }
    submissionGuard = async () => {
      check();
      if (page!.url() !== editorUrl) throw new Error("Unexpected submission URL.");
      assertAdClientReadback(await readEditor(page!), snapshot, "after");
      if (JSON.stringify(await readPublishSettings(page!)) !== JSON.stringify(settings)) {
        throw new Error("Publish settings changed before request dispatch.");
      }
    };
    expectedRequest = { content: snapshot.bodyAfter, title: snapshot.title };
    page.on("response", (response) => {
      const url = new URL(response.url());
      if (!submissionStarted || url.origin !== base.origin || url.pathname !== `/manage/post/${params.postId}.json` ||
          response.request().method() !== "PUT") return;
      let body: unknown;
      try { body = response.request().postDataJSON(); } catch { return; }
      if (isMatchingPostRequest(body, params.postId)) responses.push(response);
    });
    step = "submit";
    params.onProgress?.("Submitting correction; public verification is still required", 85);
    check();
    // Durable synchronous fence immediately before dispatch, with no intervening await.
    const fenceResult: unknown = params.onSubmissionStart();
    if (fenceResult && typeof (fenceResult as { then?: unknown }).then === "function") {
      void Promise.resolve(fenceResult).catch(() => {});
      throw new Error("Submission callback must complete synchronously.");
    }
    submissionStarted = true;
    check();
    await button.click();

    step = "observe-save-response";
    let deadline = Date.now() + 20_000;
    let captchaWait = false;
    let captchaCleared = false;
    while (Date.now() < deadline) {
      check();
      const response = responses.shift();
      if (response) {
        // Never expose response bodies, cookies, dialog text, or request payloads.
        const body: unknown = await response.json().catch(() => null);
        submissionResponse = summarizeAdClientResponse(response.status(), body);
        if (response.ok() && submissionResponse.success === true) {
          check();
          params.onProgress?.("Matching HTTP success observed; verify public HTML separately", 100);
          return result("http-success");
        }
        if (response.ok() && submissionResponse.success === null) {
          params.onProgress?.("Matching update response received; public HTML verification will determine success", 100);
          return result("inconclusive");
        }
      }
      const captcha = await page.locator(
        '#dkaptcha:visible, .capcha_layer:visible, .captcha_layer:visible, iframe[src*="dkaptcha"]:visible, iframe[src*="recaptcha/api2/bframe"]:visible',
      ).count();
      if (captcha && !captchaWait) {
        if (!headful) {
          params.onProgress?.("CAPTCHA requires a human in headful mode; save result is inconclusive", 90);
          return result("inconclusive");
        }
        captchaWait = true;
        deadline = Date.now() + 5 * 60_000;
        params.onProgress?.("CAPTCHA: solve manually in the open browser and submit if required. Waiting up to 5 minutes; do not change post settings.", 90);
      }
      if (captchaWait && !captcha && !captchaCleared) {
        captchaCleared = true;
        deadline = Math.min(deadline, Date.now() + 20_000);
        params.onProgress?.("CAPTCHA no longer visible; waiting for a matching save response", 95);
      }
      // Layer closure and navigation are deliberately not success signals.
      await page.waitForTimeout(250);
    }
    params.onProgress?.("Save result inconclusive: no matching, explicit HTTP success observed", 100);
    return result("inconclusive");
  } catch (error) {
    if (params.signal?.aborted) {
      const failure = new AdClientBrowserError("Correction aborted; verify public state if submission started.", step, submissionStarted, submissionResponse);
      failure.requestDispatched = requestDispatched;
      throw failure;
    }
    let screenshotPath: string | null = null;
    // Only the publish settings layer, never the account UI, HTML, or storage state.
    if (params.diagnosticsDir && page && !page.isClosed() && page.url() === editorUrl) {
      try {
        const layer = page.locator(".editor_layer:visible");
        if (await layer.count() !== 1) throw new Error("No safe diagnostic region.");
        await mkdir(params.diagnosticsDir, { recursive: true, mode: 0o700 });
        const target = path.join(params.diagnosticsDir, `ad-client-${params.postId}-${Date.now()}.png`);
        await layer.screenshot({ path: target, timeout: 3_000,
          mask: [layer.locator("input, textarea, iframe, img")],
        });
        screenshotPath = target;
      } catch { /* Diagnostics must not replace the save uncertainty. */ }
    }
    const failure = new AdClientBrowserError(
      fault ?? `Correction stopped during ${step}: ${error instanceof Error ? error.message.split("\n")[0] : "unknown error"}`,
      step, submissionStarted, submissionResponse, screenshotPath,
    );
    failure.requestDispatched = requestDispatched;
    throw failure;
  } finally {
    params.signal?.removeEventListener("abort", onAbort);
    await browser?.close().catch(() => {});
  }
}
