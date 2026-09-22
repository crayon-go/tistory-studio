import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn, type ChildProcess } from "node:child_process";
import Database from "better-sqlite3";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import { isolatedTestEnv } from "./test-env.mjs";
import { editorialContentHash } from "../src/lib/editorial-policy";

const HOST = "127.0.0.1";
const ROOT = process.cwd();
const SERVER_TIMEOUT_MS = 60_000;

let browser: Browser | null = null;
let server: ChildProcess | null = null;
let dataDir: string | null = null;
let distDir: string | null = null;
let smokeTsconfig: string | null = null;
let originalNextEnv: string | null = null;
let serverLogs = "";
let cleaningUp = false;
let historyScenarios = false;
let diagnosticFailureId = 0;

async function main() {
  originalNextEnv = await readFile(path.join(ROOT, "next-env.d.ts"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const artifactsParent = process.env.TISTORY_SMOKE_ARTIFACTS_DIR;
  if (artifactsParent) await access(artifactsParent);
  const artifactsDir = artifactsParent ? await mkdtemp(path.join(artifactsParent, "editor-smoke-")) : null;
  if (artifactsDir) console.log(`Screenshots retained in: ${artifactsDir}`);
  const port = await availablePort();
  const origin = `http://${HOST}:${port}`;
  dataDir = await mkdtemp(path.join(os.tmpdir(), "tistory-editor-smoke-"));
  distDir = `.next-editor-smoke-${process.pid}`;
  smokeTsconfig = `.tsconfig-editor-smoke-${process.pid}.json`;
  await writeFile(
    path.join(ROOT, smokeTsconfig),
    `${JSON.stringify({ extends: "./tsconfig.json" }, null, 2)}\n`
  );
  const isolatedEnv = isolatedTestEnv(dataDir);
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, isolatedEnv);
  await mkdir(isolatedEnv.HOME, { mode: 0o700 });
  await mkdir(path.join(dataDir, "environment"), { mode: 0o700 });
  const draftId = await seedDatabase(dataDir);

  await ensureChromiumInstalled();
  const production = process.argv.includes("--production");
  if (production) {
    server = startServer(port, dataDir, distDir, smokeTsconfig, "build");
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.once("exit", code => code === 0 ? resolve() : reject(new Error(`Smoke production build failed.\n${serverLogs}`)));
    });
    server = null;
  }
  server = startServer(port, dataDir, distDir, smokeTsconfig, production ? "start" : "dev");
  await waitForServer(`${origin}/edit/${draftId}`);

  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ acceptDownloads: true, viewport: { width: 1440, height: 900 } });
  const networkViolations: string[] = [];
  let nullDraftFields = false;
  const nullDraftConsole: string[] = [];
  const nullDraftErrors: string[] = [];
  const nullDraftMutations: string[] = [];
  let failSave = false;
  let draftPatchRequests = 0;
  let holdSaveResponse = false;
  let saveResponseCommitted = false;
  let releaseSaveResponse: (() => void) | undefined;
  let holdHomeNavigation = false;
  let homeNavigationStarted = false;
  let releaseHomeNavigation: (() => void) | undefined;
  let thumbnailRevisionRace = false;
  let retainThumbnailFailure = false;
  let thumbnailOwnSaveRace = false;
  let thumbnailRequestWaiting = false;
  let releaseThumbnailResult: (() => void) | undefined;
  let diagnosticProbeRequests = 0;
  let assistRequested = false;
  let releaseAssist: (() => void) | undefined;
  let healthFails = false;
  let settingsFailure: "http" | "mismatch" | null = null;
  let runRequests = 0;
  let planRequests = 0;
  let repairPolling = false;
  let repairPolls = 0;
  let repairComplete = false;
  let partialThumbnails = false;
  let thumbnailRequests = 0;
  let thumbnailSavedTitle: string | undefined;
  let draftStatusOverride: string | null = null;
  let adsenseMock = false;
  let adsenseGetFails = false;
  let adsensePutFails = false;
  let adsenseDelay = 0;
  let adsenseGets = 0;
  let previewAdsEnabled: boolean | undefined = true;
  let previewSettingsFail = false;
  let previewSettingsDelay = 0;
  const editorialReview = {
    id: 20, draftRevision: 0, reviewSequence: 2, rubricVersion: "smoke", modelId: "mock",
    independenceMode: "same_model_fresh_context", scores: { taskCompletion: 3, factualDiscipline: 3, titleAlignment: 4, nonDeveloperFit: 4, naturalness: 4, structure: 3 },
    verdict: "RESEARCH_REQUIRED", confidence: 0.8, validationError: null as string | null,
    findings: [{ code: "verification_incomplete", severity: "block", detail: "언어 확장을 끄는 진단의 예외와 원인 단정이 남았습니다." }],
    reviewedAt: "2026-09-20T00:00:00Z",
  };
  // Mirror the documented real canary's unresolved result, without reading its DB or calling models.
  const canaryEditorial = { current: editorialReview, reviews: [editorialReview], repair: { outcome: "applied", reasons: [] }, job: null };
  let editorialFixture: Record<string, unknown> = canaryEditorial;
  let editorialGetFails = false;
  let editorialDelay = 0;
  let editorialSnapshotRace = false;
  let editorialContextRace = false;
  let mockEditorialContextHash = "fixture-context";
  let releaseDraftRead: (() => void) | undefined;
  let waitForEditorialSnapshot: Promise<void> | undefined;
  let holdDraftThroughRepair = false;
  let releaseInitialDraft: (() => void) | undefined;
  let editorialPollFails = false;
  let editorialPosts = 0;
  let editorialPollResult: Record<string, unknown> = { id: 789, status: "running", progress: null, result: null, error: null };
  const adsenseWrites: unknown[] = [];
  let adsenseSettings = { adsenseClientId: "ca-pub-1234567890123456", adsenseInArticleSlot: "1234567890" };
  let uncertainBatch = false;
  const resolutions: unknown[] = [];
  const opsRequests = new Set<string>();
  const oldBatch = {
    id: 987, status: "succeeded", completed: 1, total: 1, unresolved: 0,
    resolvedScheduled: 0, resolvedDraft: 0, resolvedAbsent: 0,
    items: [{ id: 1, draftId: 999, title: "이전 배치 글", scheduledAt: "2026-09-21T10:00:00Z", status: "scheduled", progress: 100, mode: "publish" }],
  };
  const uncertainItem = {
    ...oldBatch.items[0], title: "원격 임시저장 확인 필요", status: "uncertain", mode: "draft",
    postId: null, handoffAt: null, url: null, resolutionOutcome: null,
  };
  const volume = { path: "/mock", status: "ok", freeBytes: 10000000000, freePercent: 80 };
  const opsFixtures: Record<string, unknown> = {
    "/api/ops/summary": {
      fetchedAt: new Date().toISOString(), usage: [], usageByDay: [], usageByModel: [], failures: [], jobs: [],
      staleJobs: 0, recentJobs: [], unresolvedPublishItems: [], backups: [], pendingPublishChecks: [], upcomingScheduled: [], refreshTasks: [],
      operations: {
        worker: { status: "stopped", heartbeatAt: null }, workerFreshness: { state: "not_running", detail: "isolated smoke: no worker" },
        backup: { freshness: "unknown", latestAutomatic: null, automaticCount: 0, manualCount: 0, preRestoreCount: 0, totalBytes: 0 },
        storage: { data: volume, backup: volume, sameFilesystem: true, breakdown: { databaseBytes: 0, thumbnailsBytes: 0, failuresBytes: 0, backupsBytes: 0 } },
      },
    },
    "/api/ops/jobs": { jobs: [], types: [], statuses: [] },
    "/api/ops/publish-failures": { failures: [], types: [] },
    "/api/gsc/refresh-tasks": { tasks: [], counts: [] },
  };

  async function screenshot(name: string) {
    if (!artifactsDir) return;
    const viewport = page.viewportSize()!;
    const filePath = path.join(artifactsDir, `${name}-${viewport.width}x${viewport.height}.png`);
    await page.screenshot({ path: filePath, animations: "disabled" });
    console.log(`screenshot: ${filePath}`);
  }

  page.on("console", (message) => {
    if (nullDraftFields && ["warning", "error"].includes(message.type())) nullDraftConsole.push(message.text());
  });
  page.on("pageerror", (error) => {
    if (nullDraftFields) nullDraftErrors.push(error.message);
  });
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/diagnostic-script-probe") diagnosticProbeRequests++;
    if (nullDraftFields && !["GET", "HEAD"].includes(request.method())) {
      nullDraftMutations.push(`${request.method()} ${url.pathname}`);
    }
    if ((url.protocol === "http:" || url.protocol === "https:") && url.origin !== origin) {
      networkViolations.push(request.url());
    }
  });
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if ((url.protocol === "http:" || url.protocol === "https:") && url.origin !== origin) {
      networkViolations.push(request.url());
      await route.abort("blockedbyclient");
      return;
    }
    if ((editorialSnapshotRace || editorialContextRace) && request.method() === "GET" && url.pathname === `/api/drafts/${draftId}`) {
      await waitForEditorialSnapshot;
    }
    if (holdHomeNavigation && url.pathname === "/" && request.headers()["rsc"] === "1") {
      homeNavigationStarted = true;
      await new Promise<void>(resolve => { releaseHomeNavigation = resolve; });
    }
    if (
      request.method() === "PATCH" &&
      url.origin === origin &&
      url.pathname === `/api/drafts/${draftId}`
    ) {
      draftPatchRequests++;
      if (holdSaveResponse) {
        const response = await route.fetch();
        saveResponseCommitted = true;
        await new Promise<void>(resolve => { releaseSaveResponse = resolve; });
        await route.fulfill({ response });
        return;
      }
      await delay(500);
      if (failSave) {
        await route.fulfill({ status: 503, json: { error: "smoke_save_failed" } });
        return;
      }
    }
    if (url.pathname === `/api/drafts/${draftId}/assist`) {
      assistRequested = true;
      await new Promise<void>((resolve) => { releaseAssist = resolve; });
      await route.fulfill({ json: { result: "AI가 제안한 대체 문단입니다." } }).catch(() => {});
      return;
    }
    if (url.pathname === `/api/drafts/${draftId}` && request.method() === "GET" && nullDraftFields) {
      const response = await route.fetch();
      await route.fulfill({ json: {
        ...await response.json(), title: null, body_md: null, meta_description: null,
        tags: null, tistory_category: null, quality_state: null, editorial_context_hash: mockEditorialContextHash,
      } });
      return;
    }
    if (url.pathname === `/api/drafts/${draftId}` && request.method() === "GET" && draftStatusOverride) {
      const response = await route.fetch();
      await route.fulfill({ json: { ...await response.json(), topic_status: draftStatusOverride, editorial_policy_version: "smoke-advisory", quality_state: "REJECTED", editorial_context_hash: mockEditorialContextHash } });
      return;
    }
    if (url.pathname === `/api/drafts/${draftId}` && request.method() === "GET") {
      const response = await route.fetch();
      const payload = { ...await response.json(), editorial_context_hash: mockEditorialContextHash };
      if (holdDraftThroughRepair) await new Promise<void>(resolve => { releaseInitialDraft = resolve; });
      await route.fulfill({ json: payload });
      return;
    }
    if (retainThumbnailFailure && request.method() === "POST" &&
        [ `/api/drafts/${draftId}/thumbnails`, `/api/drafts/${draftId}/thumbnails/main` ].includes(url.pathname)) {
      const connection = new Database(path.join(dataDir!, "studio.db"), { readonly: true });
      const row = connection.prepare("SELECT payload FROM draft_thumbnails WHERE draft_id = ?").get(draftId) as { payload: string };
      connection.close();
      const retained = JSON.parse(row.payload).slots.find((slot: { key: string }) => slot.key === "main");
      const result = { key: "main", status: "failed", candidate: null, error: "mock_generation_failed", retained, baseRevision: null, revision: null };
      if (url.pathname.endsWith("/main")) await route.fulfill({ json: result });
      else await route.fulfill({ contentType: "text/event-stream", body: `event: slot\ndata: ${JSON.stringify(result)}\n\nevent: done\ndata: {}\n\n` });
      return;
    }
    if (url.pathname === `/api/drafts/${draftId}/thumbnails`) {
      if (request.method() === "POST") {
        thumbnailRequests++;
        if (thumbnailRevisionRace || thumbnailOwnSaveRace) {
          if (thumbnailOwnSaveRace) {
            thumbnailRequestWaiting = true;
            await new Promise<void>(resolve => { releaseThumbnailResult = resolve; });
          }
          const connection = new Database(path.join(dataDir!, "studio.db"));
          if (thumbnailRevisionRace) connection.prepare("UPDATE drafts SET title = '다른 탭에서 저장한 최신 본문', revision = revision + 1 WHERE id = ?").run(draftId);
          const { revision: baseRevision } = connection.prepare("SELECT revision FROM drafts WHERE id = ?").get(draftId) as { revision: number };
          connection.prepare("UPDATE drafts SET selected_thumbnail_key = 'main', revision = revision + 1 WHERE id = ?").run(draftId);
          const cache = connection.prepare("SELECT payload FROM draft_thumbnails WHERE draft_id = ?").get(draftId) as { payload: string };
          connection.close();
          const candidate = JSON.parse(cache.payload).slots.find((slot: { key: string }) => slot.key === "main").candidate;
          await route.fulfill({ contentType: "text/event-stream", body: `event: slot\ndata: ${JSON.stringify({ key: "main", status: "done", candidate, baseRevision, revision: baseRevision + 1 })}\n\nevent: done\ndata: {}\n\n` });
          return;
        }
        const connection = new Database(path.join(dataDir!, "studio.db"), { readonly: true });
        thumbnailSavedTitle = (connection.prepare("SELECT title FROM drafts WHERE id = ?").get(draftId) as { title: string }).title;
        connection.close();
        await delay(1200);
        await route.fulfill({ contentType: "text/event-stream", body: "event: done\ndata: {}\n\n" }).catch(() => {});
        return;
      }
      if (partialThumbnails) {
        const response = await route.fetch();
        const data = await response.json();
        await route.fulfill({ json: { slots: data.slots.slice(0, 1) } });
        return;
      }
    }
    if (request.method() === "GET" && new RegExp(`^/api/drafts/${draftId}/thumbnails/(main|body1|body2|outro)$`).test(url.pathname)) {
      await route.fulfill({ contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64") });
      return;
    }
    if (url.pathname === `/api/drafts/${draftId}/repair`) {
      await route.fulfill({ json: { job: repairPolling ? { id: 456, status: "running", progress: null } : null } });
      return;
    }
    if (url.pathname === `/api/drafts/${draftId}/editorial`) {
      if (request.method() !== "GET") {
        editorialPosts++;
        await route.fulfill({ json: { job: editorialPollResult } });
      } else {
        let fixture = editorialFixture;
        if ("current" in fixture) {
          const connection = new Database(path.join(dataDir!, "studio.db"));
          const row = connection.prepare("SELECT title, meta_description, body_md, revision FROM drafts WHERE id = ?").get(draftId) as {
            title: string | null; meta_description: string | null; body_md: string | null; revision: number;
          };
          const content = { title: row.title ?? "", metaDescription: row.meta_description ?? "", bodyMd: row.body_md ?? "" };
          const hash = editorialContentHash(content);
          const contextHash = editorialContextRace ? "fixture-context-before-race" : mockEditorialContextHash;
          const bindReview = (review: unknown) => review && typeof review === "object" ? {
            ...review, contentHash: hash, contextHash,
            modelIdentity: { status: "unverified" },
          } : null;
          fixture = { ...fixture,
            snapshot: { draftId, revision: row.revision, contentHash: hash, contextHash, ...content },
            current: bindReview(fixture.current),
            reviews: Array.isArray(fixture.reviews) ? fixture.reviews.map(bindReview) : undefined,
          };
          if (editorialSnapshotRace) {
            connection.prepare("UPDATE drafts SET body_md = body_md || ?, revision = revision + 1 WHERE id = ?")
              .run("\n\n평가 응답과 초안 조회 사이에 변경된 서버 본문입니다.", draftId);
            releaseDraftRead?.();
          }
          if (editorialContextRace) {
            mockEditorialContextHash = "fixture-context-changed";
            releaseDraftRead?.();
          }
          connection.close();
        }
        await delay(editorialDelay);
        await route.fulfill({ status: editorialGetFails ? 503 : 200, json: editorialGetFails ? { error: "smoke_editorial_get_failed" } : fixture }).catch(() => {});
      }
      return;
    }
    if (url.pathname === "/api/drafts/editorial/jobs/789") {
      await route.fulfill({ status: editorialPollFails ? 503 : 200, json: editorialPollFails ? { error: "smoke_editorial_poll_failed" } : editorialPollResult });
      return;
    }
    if (url.pathname === "/api/drafts/repair/jobs/456") {
      repairPolls++;
      await delay(300);
      if (!repairComplete) await route.fulfill({ status: 503, json: { error: "smoke_poll_failure" } });
      else await route.fulfill({ json: { id: 456, status: "succeeded", progress: null } });
      return;
    }
    if (url.pathname === "/api/health") {
      opsRequests.add(url.pathname);
      await route.fulfill({ status: healthFails ? 503 : 200, json: { services: [{ id: "tistory", label: "티스토리", status: "ok", detail: "mock" }], fetchedAt: new Date().toISOString() } });
      return;
    }
    if (request.method() === "GET" && url.pathname === `/api/ops/publish-failures/${diagnosticFailureId}/diagnostics/html`) {
      await route.continue();
      return;
    }
    if (url.pathname.startsWith("/api/ops/") || url.pathname.startsWith("/api/gsc/")) {
      opsRequests.add(url.pathname);
      if (request.method() === "GET" && url.pathname in opsFixtures) {
        await route.fulfill({ json: opsFixtures[url.pathname] });
      } else {
        networkViolations.push(`unexpected Ops/GSC request: ${request.method()} ${url.pathname}`);
        await route.abort("blockedbyclient");
      }
      return;
    }
    if (["/api/tistory-login", "/api/tistory-credentials"].includes(url.pathname)) {
      await route.fulfill({ json: { saved: false, hasCredentials: false, locked: false, running: false, cooldownMs: 0 } });
      return;
    }
    if (url.pathname === "/api/publish/batches/active") {
      await route.fulfill({ json: { batch: uncertainBatch ? { ...oldBatch, unresolved: 1, items: [uncertainItem] } : oldBatch } });
      return;
    }
    if (url.pathname === "/api/publish/items/1/resolution" && request.method() === "PUT") {
      const input = request.postDataJSON();
      resolutions.push(input);
      await route.fulfill({ json: { batch: { ...oldBatch, resolvedDraft: 1, items: [{ ...uncertainItem, status: "scheduled", resolutionOutcome: input.outcome }] } } });
      return;
    }
    if (url.pathname === "/api/publish/handoffs") {
      await route.fulfill({ json: { total: 0, items: [] } });
      return;
    }
    if (url.pathname === "/api/settings" && adsenseMock) {
      if (request.method() === "GET") {
        adsenseGets++;
        await delay(adsenseDelay);
        await route.fulfill({ status: adsenseGetFails ? 503 : 200, json: adsenseGetFails
          ? { error: "smoke_adsense_get_failed" }
          : { ...adsenseSettings, adsenseEnabled: true, dailyPublishCount: 3, publishMode: "draft", excludeWeekends: false } }).catch(() => {});
      } else if (request.method() === "PUT") {
        const input = request.postDataJSON();
        adsenseWrites.push(input);
        await delay(adsenseDelay || 300);
        if (!adsensePutFails) adsenseSettings = input;
        await route.fulfill({ status: adsensePutFails ? 503 : 200, json: adsensePutFails ? { error: "smoke_adsense_put_failed" } : adsenseSettings }).catch(() => {});
      } else {
        networkViolations.push(`unexpected settings method: ${request.method()}`);
        await route.abort("blockedbyclient");
      }
      return;
    }
    if (url.pathname === "/api/settings" && request.method() === "GET") {
      await delay(previewSettingsDelay);
      if (previewSettingsFail) await route.fulfill({ status: 503, json: { error: "smoke_preview_settings_failed" } });
      else {
        const response = await route.fetch();
        await route.fulfill({ json: { ...await response.json(), adsenseEnabled: previewAdsEnabled } });
      }
      return;
    }
    if (url.pathname === "/api/settings" && request.method() === "PUT") {
      await delay(500);
      if (settingsFailure) {
        await route.fulfill({ status: settingsFailure === "http" ? 503 : 200, json: settingsFailure === "http" ? { error: "smoke_settings_failed" } : {} });
        return;
      }
    }
    if (url.pathname === "/api/publish/plan") {
      planRequests++;
      await route.fulfill({ json: { schedule: [{ draftId, title: "새 미리보기 글", scheduledAt: "2026-09-22T10:00:00Z" }] } });
      return;
    }
    if (url.pathname === "/api/publish/run") {
      runRequests++;
      await route.fulfill({ json: { batch: { ...oldBatch, id: 988 } } });
      return;
    }
    if (request.method() !== "GET" && !(request.method() === "PATCH" && url.pathname === `/api/drafts/${draftId}`) && !(request.method() === "PUT" && url.pathname === "/api/settings")) {
      networkViolations.push(`unexpected mutation: ${request.method()} ${url.pathname}`);
      await route.abort("blockedbyclient");
      return;
    }
    await route.continue();
  });

  await step("diagnostic HTML is inert when opened in the browser", async () => {
    const response = await page.goto(`${origin}/api/ops/publish-failures/${diagnosticFailureId}/diagnostics/html`);
    assert.match(response!.headers()["content-type"], /^text\/plain/);
    assert.equal(response!.headers()["x-content-type-options"], "nosniff");
    assert.match(await page.locator("body").innerText(), /diagnostic-script-probe/);
    assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-diagnostic-script")), null);
    assert.equal(diagnosticProbeRequests, 0);
  });

  await step("nullable draft fields load as empty local values without warnings or autosave", async () => {
    nullDraftFields = true;
    editorialFixture = { current: null, reviews: [], repair: null, job: null };
    await page.goto(`${origin}/edit/${draftId}`);
    for (const label of ["글 제목", "본문 Markdown", "메타 설명", "태그", "티스토리 카테고리"]) {
      const control = page.getByLabel(label, { exact: true });
      await control.waitFor();
      assert.equal(await control.inputValue(), "", `${label} must normalize null locally`);
    }
    await page.locator("summary").filter({ hasText: "발행 전 확인" }).click();
    await page.getByText("품질 상태: LEGACY", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "발행대기로", exact: true }).isDisabled(), true);
    await page.getByRole("region", { name: "본문 미리보기" }).waitFor();
    await waitForText(page.locator("summary").filter({ hasText: "독립 편집 평가" }), "미검토");
    // Wait past the 1500ms autosave debounce and the mocked 500ms PATCH delay.
    await delay(2500);
    assert.deepEqual(nullDraftConsole, [], "null fields must not produce React warnings or errors");
    assert.deepEqual(nullDraftErrors, [], "null fields must not crash quality checks or preview");
    assert.deepEqual(nullDraftMutations, [], "opening null fields must not PATCH or emit debug POSTs");
    nullDraftFields = false;
    editorialFixture = canaryEditorial;
  });

  await step("editor labels", async () => {
    await page.goto(`${origin}/edit/${draftId}`);
    for (const label of [
      "글 제목",
      "메타 설명",
      "태그",
      "티스토리 카테고리",
      "본문 Markdown",
    ]) {
      const control = page.getByLabel(label);
      await control.waitFor({ state: "visible" });
      assert.equal(await control.count(), 1, `${label} control should be unique`);
    }
  });

  await step("desktop body and preview remain usable with four images", async () => {
    await page.getByRole("button", { name: "삽화 3 (마무리) 확대" }).waitFor();
    const body = await page.getByLabel("본문 Markdown").boundingBox();
    const preview = await page.getByRole("region", { name: "본문 미리보기" }).boundingBox();
    assert(body && preview);
    assert(body.height >= 440, `body height: ${body.height}`);
    assert(preview.height >= 450, `preview height: ${preview.height}`);
    assert(body.y + body.height <= 901, "body must fit within desktop viewport");
    assert.equal(await page.locator("details[open]").count(), 0);
    const images = await page.getByRole("button", { name: /확대$/ }).all();
    assert.equal(images.length, 4);
    const boxes = await Promise.all(images.map((image) => image.boundingBox()));
    assert(boxes.every((box) => box && box.y === boxes[0]?.y), "images must form one strip");
    console.log(`desktop rectangles: body ${body.width}x${body.height}, preview ${preview.width}x${preview.height}`);
    await screenshot("editor-compact");
  });

  await step("publish preview renders local images and inert ad placeholders at shared boundaries", async () => {
    const preview = page.getByRole("region", { name: "본문 미리보기" });
    await preview.getByRole("heading", { name: "발행 구성 미리보기" }).waitFor();
    await preview.getByText("광고 켜짐", { exact: false }).waitFor();
    assert.equal(await preview.locator("[data-article-image]").count(), 3);
    assert.equal(await preview.locator('[data-article-ad="placeholder"]').count(), 2);
    for (const slot of ["body1", "body2", "outro"]) {
      const image = preview.locator(`[data-article-image="${slot}"] img`);
      await image.scrollIntoViewIfNeeded();
      await poll(() => image.evaluate((node) => (node as HTMLImageElement).complete && (node as HTMLImageElement).naturalWidth > 0), `preview image ${slot} did not load`);
      assert.equal(await image.getAttribute("src"), `/api/drafts/${draftId}/thumbnails/${slot}?v=smoke`);
      assert.equal(await image.getAttribute("alt"), `smoke ${slot} "<&`);
    }
    assert.equal(await preview.locator("script, ins, iframe, [data-ad-client], [data-ad-slot], [onerror]").count(), 0);
    const order = await preview.locator("h3, [data-article-image], [data-article-ad]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-article-image") ?? node.getAttribute("data-article-ad") ?? node.textContent));
    assert.deepEqual(order, ["첫 번째 섹션", "body1", "두 번째 섹션", "placeholder", "세 번째 섹션", "body2", "네 번째 섹션", "placeholder", "마지막 섹션", "outro", "함께 보면 좋은 글"]);
    assert.equal(opsRequests.has("/api/health"), false, "editor preview must not probe paid health endpoints");
    await preview.evaluate((element) => { element.scrollTop = 0; });
  });

  await step("preview settings distinguish loading, disabled, unknown and error without writes", async () => {
    previewSettingsDelay = 800;
    await page.reload();
    await page.getByText("광고 설정 확인 중...", { exact: true }).waitFor();
    await page.getByText("광고 켜짐", { exact: false }).waitFor();
    previewSettingsDelay = 0;
    for (const state of ["disabled", "unknown", "error"] as const) {
      previewAdsEnabled = state === "disabled" ? false : undefined;
      previewSettingsFail = state === "error";
      await page.reload();
      await page.getByText(state === "disabled" ? "광고 꺼짐" : state === "unknown" ? "광고 설정 알 수 없음" : "광고 설정 조회 실패", { exact: false }).waitFor();
      assert.equal(await page.locator("[data-article-ad]").count(), 0);
    }
    previewAdsEnabled = true;
    previewSettingsFail = false;
    await page.reload();
    await page.getByText("광고 켜짐", { exact: false }).waitFor();
  });

  await step("collapsed editorial summary exposes current canary warning and correction failures", async () => {
    const summary = page.locator("summary").filter({ hasText: "독립 편집 평가" });
    await waitForText(summary, "추가 조사 필요 (RESEARCH_REQUIRED)");
    await waitForText(summary, editorialReview.findings[0].detail);
    await waitForText(summary, "공식 근거 보완 후 수동 검토");
    assert.equal(await page.locator("details[open]").count(), 0);
    for (const [outcome, label] of [["malformed", "수정 실패 (응답 형식 오류)"], ["guard_rejected", "수정 거부 (보존 검사)"], ["unchanged", "수정 미반영"], ["failed", "수정 실패"]]) {
      editorialFixture = { ...canaryEditorial, repair: { outcome, reasons: ["patch 1 거부: 기존 헤딩 삭제·순서 변경"] } };
      await page.reload();
      await waitForText(summary, label);
      await waitForText(summary, "RESEARCH_REQUIRED");
      await waitForText(summary, "기존 헤딩 삭제·순서 변경");
      assert.equal(await page.locator("details[open]").count(), 0);
    }
    assert.equal(editorialPosts, 0, "reading warnings must not start paid evaluation");
    await screenshot("editor-editorial-research-required");
  });

  await step("editorial loading, GET failure, unreviewed, rejected and invalid responses stay distinct", async () => {
    const summary = page.locator("summary").filter({ hasText: "독립 편집 평가" });
    editorialDelay = 1000;
    editorialGetFails = true;
    await page.reload();
    await waitForText(summary, "상태 확인 중");
    await waitForText(summary, "조회 실패");
    await waitForText(summary, "smoke_editorial_get_failed");
    assert.doesNotMatch(await summary.innerText(), /미검토|현재 본문 통과/);
    editorialDelay = 0;
    editorialGetFails = false;
    editorialFixture = {};
    await page.reload();
    await waitForText(summary, "조회 실패");
    await waitForText(summary, "조회 응답 형식이 올바르지 않습니다");
    assert.doesNotMatch(await summary.innerText(), /미검토/);
    editorialFixture = { current: null, reviews: [], repair: null, job: null };
    await page.reload();
    await waitForText(summary, "미검토");
    assert.doesNotMatch(await summary.innerText(), /검토 후 변경됨/);
    for (const invalid of [false, true]) {
      const review = { ...editorialReview, verdict: "REJECTED", validationError: invalid ? "평가 JSON 응답이 잘렸습니다." : null };
      editorialFixture = { current: review, reviews: [review], repair: null, job: null };
      await page.reload();
      await waitForText(summary, invalid ? "평가 응답 오류" : "검토 반려 (REJECTED)");
      await waitForText(summary, invalid ? "평가 JSON 응답이 잘렸습니다." : editorialReview.findings[0].detail);
    }
  });

  await step("PASS only describes the latest unchanged content, including delayed GET and saved stale history", async () => {
    const summary = page.locator("summary").filter({ hasText: "독립 편집 평가" });
    const pass = { ...editorialReview, verdict: "PASS", findings: [] };
    editorialFixture = { current: pass, reviews: [pass], repair: null, job: null };
    await page.reload();
    await waitForText(summary, "현재 본문 통과 (PASS)");
    const body = page.getByLabel("본문 Markdown");
    const original = await body.inputValue();
    await body.fill(`${original}\n\n직접 수정한 문장입니다.`);
    await waitForText(summary, "검토 후 변경됨");
    assert.doesNotMatch(await summary.innerText(), /현재 본문 통과/);
    await body.fill(original);
    await waitForText(summary, "현재 본문 통과");
    editorialDelay = 1200;
    await page.reload();
    await body.waitFor();
    await body.fill(`${original}\n\n조회 중 수정한 문장입니다.`);
    await waitForText(summary, "검토 후 변경됨");
    assert.doesNotMatch(await summary.innerText(), /현재 본문 통과/);
    await body.fill(original);
    editorialDelay = 0;
    for (const current of [null, pass]) {
      editorialFixture = { current, reviews: [{ ...editorialReview, id: 21 }, pass], repair: null, job: null };
      await page.reload();
      await waitForText(summary, "검토 후 변경됨");
      assert.doesNotMatch(await summary.innerText(), /현재 본문 통과/);
    }
  });

  await step("parallel initial reads cannot attach an old PASS to newer server content", async () => {
    const pass = { ...editorialReview, verdict: "PASS", findings: [] };
    editorialFixture = { current: pass, reviews: [pass], repair: null, job: null };
    editorialSnapshotRace = true;
    waitForEditorialSnapshot = new Promise<void>(resolve => { releaseDraftRead = resolve; });
    await page.reload();
    await page.getByLabel("본문 Markdown").waitFor();
    const summary = page.locator("summary").filter({ hasText: "독립 편집 평가" });
    await waitForText(summary, "검토 후 변경됨");
    assert.match(await page.getByLabel("본문 Markdown").inputValue(), /초안 조회 사이에 변경된 서버 본문/);
    assert.doesNotMatch(await summary.innerText(), /현재 본문 통과/);
    editorialSnapshotRace = false;
    editorialFixture = { current: pass, reviews: [pass], repair: null, job: null };
    await page.reload();
    await waitForText(summary, "현재 본문 통과");
    await summary.click();
    await page.getByText("모델 분리 미확인 · 새 컨텍스트", { exact: false }).waitFor();
    await summary.click();
  });

  await step("evidence-only changes between initial reads invalidate PASS without a revision bump", async () => {
    const pass = { ...editorialReview, verdict: "PASS", findings: [] };
    editorialFixture = { current: pass, reviews: [pass], repair: null, job: null };
    editorialContextRace = true;
    waitForEditorialSnapshot = new Promise<void>(resolve => { releaseDraftRead = resolve; });
    await page.reload();
    await page.getByLabel("본문 Markdown").waitFor();
    const summary = page.locator("summary").filter({ hasText: "독립 편집 평가" });
    await waitForText(summary, "검토 후 변경됨");
    assert.doesNotMatch(await summary.innerText(), /현재 본문 통과/);
    editorialContextRace = false;
    mockEditorialContextHash = "fixture-context";
  });

  await step("observed repair completion invalidates PASS before a delayed initial draft arrives", async () => {
    const pass = { ...editorialReview, verdict: "PASS", findings: [] };
    editorialFixture = { current: pass, reviews: [pass], repair: null, job: null };
    holdDraftThroughRepair = true;
    repairPolling = true;
    repairComplete = true;
    const completion = page.waitForResponse(response => new URL(response.url()).pathname === "/api/drafts/repair/jobs/456");
    await page.reload();
    await poll(() => Boolean(releaseInitialDraft), "initial draft was not held");
    await (await completion).finished();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    holdDraftThroughRepair = false;
    releaseInitialDraft?.();
    await page.getByLabel("본문 Markdown").waitFor();
    await page.getByRole("alert").filter({ hasText: "수리가 완료되었습니다" }).waitFor();
    const summary = page.locator("summary").filter({ hasText: "독립 편집 평가" });
    await waitForText(summary, "검토 후 변경됨");
    assert.doesNotMatch(await summary.innerText(), /현재 본문 통과/);
    repairPolling = false;
    repairComplete = false;
  });

  await step("editorial poll failure and completion retain edits without claiming a current PASS", async () => {
    const summary = page.locator("summary").filter({ hasText: "독립 편집 평가" });
    editorialFixture = { ...canaryEditorial, job: editorialPollResult };
    editorialPollFails = true;
    await page.reload();
    await waitForText(summary, "검토 중");
    await page.getByRole("alert").filter({ hasText: "smoke_editorial_poll_failed" }).waitFor();
    const body = page.getByLabel("본문 Markdown");
    const original = await body.inputValue();
    await body.fill(`${original}\n\n검토 중 직접 편집`);
    editorialPollResult = { id: 789, status: "failed", error: "smoke_editorial_job_failed", progress: null, result: null };
    editorialPollFails = false;
    await waitForText(summary, "평가 실패");
    await waitForText(summary, "smoke_editorial_job_failed");
    assert.equal(await body.inputValue(), `${original}\n\n검토 중 직접 편집`);
    await body.fill(original);
    editorialPollResult = { id: 789, status: "succeeded", error: null, progress: null, result: { verdict: "PASS", resultRevision: 1, repairOutcome: "applied" } };
    editorialFixture = { ...canaryEditorial, job: editorialPollResult };
    await page.reload();
    await waitForText(summary, "서버 평가 PASS · 현재 편집 미확인");
    assert.doesNotMatch(await summary.innerText(), /현재 본문 통과/);
    editorialFixture = { current: null, reviews: [], repair: null, job: { id: 789, status: "cancelled" } };
    await page.reload();
    await waitForText(summary, "검토 취소됨");
    assert.equal(editorialPosts, 0);
    editorialFixture = canaryEditorial;
    await page.reload();
    await waitForText(summary, "RESEARCH_REQUIRED");
  });

  await step("thumbnail controls and lightbox keyboard behavior", async () => {
    assert.equal(await page.locator("button button").count(), 0, "buttons must not be nested");

    const zoom = page.getByRole("button", { name: "대표 (첫 문단 뒤) 확대" });
    const download = page.getByRole("button", { name: "대표 (첫 문단 뒤) 다운로드" });
    await zoom.waitFor({ state: "visible" });
    assert.equal(await download.count(), 1);

    const downloadEvent = page.waitForEvent("download");
    await download.click();
    await downloadEvent;

    const selected = page.locator('button[aria-pressed]');
    assert.equal(await selected.getAttribute("aria-pressed"), "false");

    await zoom.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "이미지 미리보기", exact: true });
    await dialog.waitFor({ state: "visible" });

    const close = dialog.getByRole("button", { name: "닫기" });
    const dialogDownload = dialog.getByRole("button", { name: "다운로드" });
    assert.equal(await isFocused(close), true, "close button should receive initial focus");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await isFocused(dialogDownload), true, "Shift+Tab should wrap to the last control");
    await page.keyboard.press("Tab");
    assert.equal(await isFocused(close), true, "Tab should wrap to the first control");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    assert.equal(await isFocused(zoom), true, "focus should return to the zoom opener");

    await selected.click();
    await waitForAttribute(selected, "aria-pressed", "true");
    await waitForSave(page, "저장되지 않은 변경");
    await waitForSave(page, "자동 저장 중");
    await waitForSave(page, "저장됨");
    const mainImage = page.locator('[data-article-image="main"] img');
    await mainImage.waitFor();
    assert.equal(await mainImage.getAttribute("src"), `/api/drafts/${draftId}/thumbnails/main?v=smoke`);
  });

  await step("mobile publish preview stays within the viewport", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    const preview = page.getByRole("region", { name: "본문 미리보기" });
    await preview.scrollIntoViewIfNeeded();
    const box = await preview.boundingBox();
    assert(box && box.width <= 390, `mobile preview width: ${box?.width}`);
    assert(box.height >= 500, `mobile preview height: ${box.height}`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "mobile page has horizontal overflow");
    await screenshot("editor-mobile");
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await step("immediate back saves before navigation", async () => {
    const title = "즉시 뒤로 저장 검증";
    await page.getByLabel("글 제목").fill(title);
    await page.getByRole("button", { name: "뒤로", exact: true }).click();
    await page.waitForURL(origin + "/");
    await page.goto(`${origin}/edit/${draftId}`);
    await poll(async () => await page.getByLabel("글 제목").inputValue() === title, "latest edit lost on back");
  });

  await step("missing and cancelled images settle, regeneration saves first", async () => {
    partialThumbnails = true;
    await page.reload();
    await page.getByText("미생성", { exact: true }).first().waitFor();
    assert.equal(await page.getByText("미생성", { exact: true }).count(), 3);
    const title = "이미지 생성 전에 저장할 최신 제목";
    await page.getByLabel("글 제목").fill(title);
    await page.getByRole("button", { name: "다시 생성", exact: true }).click();
    await poll(() => thumbnailRequests === 1, "mock image request did not start");
    assert.equal(await page.locator("[data-article-image]").count(), 0, "regeneration must hide obsolete preview candidates");
    assert.equal(thumbnailSavedTitle, title, "regeneration started before latest draft save");
    await page.getByRole("button", { name: "생성 취소", exact: true }).click();
    await page.getByText("생성 취소됨. 서버에 저장된 이전 이미지", { exact: false }).waitFor();
    await page.locator('[data-article-image="main"] img').waitFor();
    assert.equal(await page.getByText("최대 10분", { exact: true }).count(), 0);
    partialThumbnails = false;
    await page.reload();
    await page.getByLabel("글 제목").waitFor();
  });

  await step("shared publish gates remain advisory and remote statuses warn local-only", async () => {
    draftStatusOverride = "review";
    await page.reload();
    const ready = page.getByRole("button", { name: "발행대기로", exact: true });
    await ready.waitFor();
    assert.equal(await ready.isEnabled(), true, "editorial REJECTED must not be an extra client gate");
    const title = await page.getByLabel("글 제목").inputValue();
    await page.getByLabel("글 제목").fill("");
    assert.equal(await ready.isEnabled(), false, "empty title must use shared hard block");
    await page.getByLabel("글 제목").fill(title);
    const category = await page.getByLabel("티스토리 카테고리").inputValue();
    await page.getByLabel("티스토리 카테고리").fill("");
    assert.equal(await ready.isEnabled(), false, "category is a shared hard block");
    await page.getByLabel("티스토리 카테고리").fill(category);
    for (const status of ["scheduled", "published"]) {
      draftStatusOverride = status;
      await page.reload();
      await page.getByText("로컬 초안만 수정합니다.", { exact: false }).waitFor();
      assert.equal(await ready.isEnabled(), false);
      assert.equal(await page.getByText("발행 가능", { exact: true }).count(), 0);
      assert.match(await ready.getAttribute("title") ?? "", /검수 또는 발행대기 상태/);
    }
    draftStatusOverride = null;
    await page.reload();
    await page.getByLabel("글 제목").waitFor();
  });

  await step("back waits for in-flight save and then saves newer edits", async () => {
    await page.getByLabel("글 제목").fill("먼저 저장할 제목");
    await waitForSave(page, "자동 저장 중");
    await page.getByLabel("글 제목").fill("저장 도중 바꾼 최신 제목");
    await page.getByRole("button", { name: "뒤로", exact: true }).click();
    await page.waitForURL(origin + "/");
    await page.goto(`${origin}/edit/${draftId}`);
    await poll(async () => await page.getByLabel("글 제목").inputValue() === "저장 도중 바꾼 최신 제목", "in-flight save lost newer edit");
  });

  await step("failed save blocks back and preserves editing", async () => {
    failSave = true;
    await page.getByLabel("글 제목").fill("실패해도 유지할 제목");
    await page.getByRole("button", { name: "뒤로", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "smoke_save_failed" }).waitFor();
    assert.equal(new URL(page.url()).pathname, `/edit/${draftId}`);
    assert.equal(await page.getByLabel("글 제목").inputValue(), "실패해도 유지할 제목");
    failSave = false;
    await page.getByRole("button", { name: "저장", exact: true }).click();
    await waitForSave(page, "저장됨");
  });

  await step("AI response cannot overwrite newer body or metadata", async () => {
    const body = page.getByLabel("본문 Markdown");
    await body.evaluate((element) => {
      const textarea = element as HTMLTextAreaElement;
      textarea.focus();
      textarea.setSelectionRange(0, textarea.value.length);
    });
    await page.getByRole("button", { name: "쉽게", exact: true }).click();
    await poll(() => assistRequested, "assist request not observed");
    const edited = "AI 요청 중 직접 작성한 본문입니다. 이 편집을 덮어쓰면 안 됩니다.";
    await body.fill(edited);
    await page.getByLabel("태그", { exact: true }).fill("최신태그,유지");
    releaseAssist?.();
    await page.getByLabel("미적용 AI 결과").waitFor();
    assert.equal(await body.inputValue(), edited);
    assert.equal(await page.getByLabel("태그", { exact: true }).inputValue(), "최신태그,유지");
    await page.getByRole("button", { name: "결과 닫기" }).click();
    await waitForSave(page, "저장됨");
  });

  await step("poll errors are visible, completion never reloads edits, unmount stops polling", async () => {
    repairPolling = true;
    await page.reload();
    await page.getByRole("alert").filter({ hasText: "smoke_poll_failure" }).waitFor();
    await page.getByLabel("글 제목").fill("수리 중에도 보존할 편집");
    repairComplete = true;
    await page.getByRole("alert").filter({ hasText: "수리가 완료" }).waitFor();
    assert.equal(await page.getByLabel("글 제목").inputValue(), "수리 중에도 보존할 편집");
    await waitForSave(page, "저장됨");
    repairComplete = false;
    await page.reload();
    await page.getByRole("alert").filter({ hasText: "smoke_poll_failure" }).waitFor();
    await page.getByRole("button", { name: "뒤로", exact: true }).click();
    await page.waitForURL(origin + "/");
    const afterLeaving = repairPolls;
    await delay(2000);
    assert.equal(repairPolls, afterLeaving, "editor polling continued after unmount");
    repairPolling = false;
  });

  await step("settings failures block execution and preview is distinct from old batch", async () => {
    const connection = new Database(path.join(dataDir!, "studio.db"));
    connection.prepare("UPDATE topics SET status = 'ready' WHERE id = (SELECT topic_id FROM drafts WHERE id = ?)").run(draftId);
    connection.close();
    healthFails = true;
    await page.reload();
    await page.getByRole("button", { name: "확인 불가", exact: true }).waitFor();
    assert.equal(await page.getByText("Today Command", { exact: true }).count(), 0);
    await page.getByRole("button", { name: "새 주제 추천", exact: true }).first().waitFor();
    await page.getByText("이전 배치 글", { exact: true }).waitFor();
    healthFails = false;
    settingsFailure = "http";
    await page.getByRole("button", { name: "예약 발행 실행", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "smoke_settings_failed" }).waitFor();
    assert.equal(runRequests, 0);
    settingsFailure = "mismatch";
    await page.getByRole("button", { name: "예약 발행 실행", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "저장된 설정이" }).waitFor();
    assert.equal(runRequests, 0);
    settingsFailure = null;
    await page.getByRole("button", { name: "임시저장", exact: true }).click();
    await page.getByRole("button", { name: "스케줄 미리보기", exact: true }).click();
    assert.equal(planRequests, 0, "preview ran before settings save");
    await page.getByText("새 미리보기 글", { exact: true }).waitFor();
    assert.equal(await page.getByText("이전 배치 글", { exact: true }).count(), 0);
    assert.equal(planRequests, 1);
    assert.equal(runRequests, 0);
    await page.getByRole("button", { name: "임시저장 실행", exact: true }).click();
    assert.equal(runRequests, 0, "execution ran before settings verification");
    await poll(() => runRequests === 1, "verified settings did not allow mocked execution");
    const saved = await page.request.get(`${origin}/api/settings`);
    assert.equal((await saved.json()).publishMode, "draft", "execution mode was not saved");
  });

  await step("uncertain remote draft requires evidence and does not become published", async () => {
    uncertainBatch = true;
    await page.reload();
    const confirmDraft = page.getByRole("button", { name: "임시저장 확인 → 발행 대기", exact: true });
    await confirmDraft.waitFor();
    assert.equal(await page.getByRole("button", { name: "예약/발행 확인", exact: true }).count(), 0);
    await screenshot("home-uncertainty");
    page.once("dialog", (dialog) => void dialog.dismiss());
    await confirmDraft.click();
    assert.equal(resolutions.length, 0, "cancelled evidence prompt must not write");
    const evidence = "테스트에서 제목과 본문이 일치하는 임시저장 확인";
    const answer = (dialog: import("playwright").Dialog) => void dialog.accept(dialog.message().includes("sequence") ? "42" : evidence);
    page.on("dialog", answer);
    try {
      await confirmDraft.click();
      await poll(() => resolutions.length === 1, "mock resolution not received");
    } finally {
      page.off("dialog", answer);
    }
    assert.deepEqual(resolutions[0], { outcome: "confirmed_draft", note: evidence, draftSequence: 42 });
    await page.getByText("발행 대기", { exact: true }).waitFor();
    assert.equal(await page.getByText("예약됨", { exact: true }).count(), 0);
    uncertainBatch = false;
  });

  await step("Ops AdSense failed GET is visible and save stays disabled", async () => {
    adsenseMock = true;
    adsenseGetFails = true;
    await page.goto(`${origin}/ops`);
    await page.getByRole("heading", { name: "Ops", exact: true }).waitFor();
    assert.equal(adsenseGets, 0, "collapsed panel should not fetch settings");
    await page.locator("summary").filter({ hasText: "본문 광고 설정" }).click();
    await page.getByRole("alert").filter({ hasText: "smoke_adsense_get_failed" }).waitFor();
    assert.equal(await page.getByLabel("게시자 ID", { exact: true }).isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: "저장", exact: true }).isDisabled(), true);
    assert.equal(adsenseWrites.length, 0);
    await screenshot("ops-adsense-get-error");
  });

  await step("Ops AdSense retries GET, preserves failed PUT edits and saves paired settings", async () => {
    adsenseGetFails = false;
    await page.getByRole("button", { name: "다시 불러오기" }).click();
    const clientId = page.getByLabel("게시자 ID", { exact: true });
    const slot = page.getByLabel("광고 단위 ID (슬롯)", { exact: true });
    await poll(async () => await clientId.isEnabled(), "settings retry did not enable form");
    assert.equal(await clientId.inputValue(), adsenseSettings.adsenseClientId);
    assert.equal(await slot.inputValue(), adsenseSettings.adsenseInArticleSlot);
    const pair = { adsenseClientId: "ca-pub-9876543210987654", adsenseInArticleSlot: "9876543210" };
    await clientId.fill(pair.adsenseClientId);
    await slot.fill(pair.adsenseInArticleSlot);
    adsensePutFails = true;
    await page.getByRole("button", { name: "저장", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "smoke_adsense_put_failed" }).waitFor();
    assert.equal(await clientId.inputValue(), pair.adsenseClientId);
    assert.equal(await slot.inputValue(), pair.adsenseInArticleSlot);
    assert.equal(await page.getByText("저장했습니다.", { exact: true }).count(), 0);
    adsensePutFails = false;
    await page.getByRole("button", { name: "저장", exact: true }).click();
    await page.getByText("저장했습니다.", { exact: true }).waitFor();
    assert.deepEqual(adsenseWrites, [pair, pair], "publisher ID and slot must be sent together, without unrelated settings");
    assert.deepEqual(adsenseSettings, pair);
    for (const endpoint of [...Object.keys(opsFixtures), "/api/health"]) assert(opsRequests.has(endpoint), `${endpoint} mount mock not exercised`);
    await screenshot("ops-adsense-saved");
  });

  await step("Ops AdSense aborts pending GET and PUT on client-side unmount", async () => {
    for (const method of ["GET", "PUT"]) {
      await page.goto(`${origin}/ops`);
      const summary = page.locator("summary").filter({ hasText: "본문 광고 설정" });
      if (method === "PUT") {
        await summary.click();
        await poll(async () => await page.getByLabel("게시자 ID", { exact: true }).isEnabled(), "settings did not load");
      }
      adsenseDelay = 2500;
      const pending = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/settings" && request.method() === method);
      if (method === "GET") await summary.click();
      else await page.getByRole("button", { name: "저장", exact: true }).click();
      const request = await pending;
      const aborted = page.waitForEvent("requestfailed", { predicate: (failed) => failed === request, timeout: 2000 }).then(() => true, () => false);
      await page.getByRole("link", { name: "Studio", exact: true }).click();
      await page.waitForURL(origin + "/");
      assert.equal(await aborted, true, `AdSense ${method} continued after unmount`);
      adsenseDelay = 0;
    }
    adsenseMock = false;
  });

  await step("autosave status and persistence", async () => {
    await page.goto(`${origin}/edit/${draftId}`);
    await page.getByLabel("글 제목").waitFor();
    const title = `브라우저 스모크 ${Date.now()}`;
    const saveStatus = page.locator('[role="status"][aria-live="polite"]');
    await page.getByLabel("글 제목").fill(title);
    await waitForText(saveStatus, "저장되지 않은 변경");
    await waitForText(saveStatus, "자동 저장 중");
    await waitForText(saveStatus, "저장됨");

    const persisted = new Database(path.join(dataDir!, "studio.db"), { readonly: true });
    try {
      await poll(() => {
        const row = persisted.prepare("SELECT title FROM drafts WHERE id = ?").get(draftId) as
          | { title: string }
          | undefined;
        return row?.title === title;
      }, "autosaved title was not persisted");
    } finally {
      persisted.close();
    }
  });

  historyScenarios = true;
  await step("browser Back flushes debounced edits and preserves Forward history", async () => {
    await page.goto(origin + "/");
    await page.locator(`a[href="/edit/${draftId}"]`).first().click();
    await page.getByLabel("글 제목").waitFor();
    const historyLength = await page.evaluate(() => history.length);
    const title = "브라우저 뒤로가기 직전 제목";
    const body = "브라우저 뒤로가기 직전에 입력한 본문입니다.";
    await page.getByLabel("글 제목").fill(title);
    await page.getByLabel("본문 Markdown").fill(body);
    await page.getByLabel("태그", { exact: true }).fill("브라우저,보존");
    await page.evaluate(() => history.back());
    await page.getByLabel("글 제목").waitFor({ state: "detached" });
    await page.waitForURL(origin + "/");
    const saved = await page.request.get(`${origin}/api/drafts/${draftId}`).then(r => r.json());
    assert.equal(saved.title, title);
    assert.equal(saved.body_md, body);
    assert.equal(saved.tags, "브라우저,보존");
    assert.equal(await page.evaluate(() => history.length), historyLength, "guard added a history entry");
    await page.evaluate(() => history.forward());
    await page.getByLabel("글 제목").waitFor();
    assert.equal(await page.getByLabel("글 제목").inputValue(), title);
    assert.equal(await page.evaluate(() => history.length), historyLength);
  });

  await step("browser Back waits for an in-flight save and newer edits", async () => {
    await page.getByLabel("글 제목").fill("브라우저 이동 전 먼저 저장할 제목");
    await waitForSave(page, "자동 저장 중");
    const title = "브라우저 이동 중에도 보존할 최신 제목";
    await page.getByLabel("글 제목").fill(title);
    await page.evaluate(() => history.back());
    await page.getByLabel("글 제목").waitFor({ state: "detached" });
    await page.waitForURL(origin + "/");
    assert.equal((await page.request.get(`${origin}/api/drafts/${draftId}`).then(r => r.json())).title, title);
    await page.evaluate(() => history.forward());
    await page.getByLabel("글 제목").waitFor();
  });

  await step("browser Back after reloading the editor still saves before leaving", async () => {
    await page.reload();
    await page.getByLabel("글 제목").waitFor();
    const title = "새로고침 뒤의 뒤로가기도 저장";
    await page.getByLabel("글 제목").fill(title);
    await page.evaluate(() => history.back());
    await page.getByLabel("글 제목").waitFor({ state: "detached" });
    await page.waitForURL(origin + "/");
    assert.equal((await page.request.get(`${origin}/api/drafts/${draftId}`).then(r => r.json())).title, title);
    await page.evaluate(() => history.forward());
    await page.getByLabel("글 제목").waitFor();
  });

  await step("failed saves keep browser Back on the editor and allow retry", async () => {
    failSave = true;
    const title = "브라우저 저장 실패에도 유지할 제목";
    await page.getByLabel("글 제목").fill(title);
    await page.evaluate(() => history.back());
    await page.getByRole("alert").filter({ hasText: "smoke_save_failed" }).waitFor();
    assert.equal(new URL(page.url()).pathname, `/edit/${draftId}`);
    assert.equal(await page.getByLabel("글 제목").inputValue(), title);
    failSave = false;
    await page.getByRole("button", { name: "저장", exact: true }).click();
    await waitForSave(page, "저장됨");
    await page.evaluate(() => history.back());
    await page.getByLabel("글 제목").waitFor({ state: "detached" });
    await page.waitForURL(origin + "/");
    await page.evaluate(() => history.forward());
    await page.getByLabel("글 제목").waitFor();
  });

  await step("repeated browser Back during saving does not duplicate writes or lose history", async () => {
    const title = "뒤로가기를 반복해도 한 번만 저장";
    await page.getByLabel("글 제목").fill(title);
    const before = draftPatchRequests;
    const pending = page.waitForRequest(request => request.method() === "PATCH" && new URL(request.url()).pathname === `/api/drafts/${draftId}`);
    await page.evaluate(() => history.back());
    await pending;
    await page.evaluate(() => history.back());
    await page.getByLabel("글 제목").waitFor({ state: "detached" });
    await page.waitForURL(origin + "/");
    assert.equal(draftPatchRequests, before + 1);
    assert.equal((await page.request.get(`${origin}/api/drafts/${draftId}`).then(r => r.json())).title, title);
    await page.evaluate(() => history.forward());
    await page.getByLabel("글 제목").waitFor();
  });

  await step("revision conflicts block browser Back without overwriting either version", async () => {
    const connection = new Database(path.join(dataDir!, "studio.db"));
    connection.prepare("UPDATE drafts SET title = '다른 편집자의 제목', revision = revision + 1 WHERE id = ?").run(draftId);
    connection.close();
    await page.getByLabel("글 제목").fill("충돌해도 유지할 로컬 제목");
    await page.evaluate(() => history.back());
    await page.getByRole("alert").filter({ hasText: "다른 저장이 먼저 반영" }).waitFor();
    assert.equal(new URL(page.url()).pathname, `/edit/${draftId}`);
    assert.equal(await page.getByLabel("글 제목").inputValue(), "충돌해도 유지할 로컬 제목");
    const before = draftPatchRequests;
    await page.evaluate(() => history.back());
    await delay(200);
    assert.equal(new URL(page.url()).pathname, `/edit/${draftId}`);
    assert.equal(draftPatchRequests, before, "conflicted navigation retried a stale write");
    assert.equal((await page.request.get(`${origin}/api/drafts/${draftId}`).then(r => r.json())).title, "다른 편집자의 제목");
    page.once("dialog", dialog => { void dialog.accept(); });
    await page.reload();
    await page.getByLabel("글 제목").waitFor();
  });

  await step("multi-entry browser history traversals save without replacing the destination", async () => {
    await page.goto(origin + "/ops");
    await page.getByRole("link", { name: "Studio", exact: true }).click();
    await page.waitForURL(origin + "/");
    await page.locator(`a[href="/edit/${draftId}"]`).first().click();
    await page.getByLabel("글 제목").waitFor();
    const title = "두 단계 뒤로가기 저장";
    await page.getByLabel("글 제목").fill(title);
    await page.evaluate(() => history.go(-2));
    await page.getByLabel("글 제목").waitFor({ state: "detached" });
    await page.waitForURL(origin + "/ops");
    assert.equal((await page.request.get(`${origin}/api/drafts/${draftId}`).then(r => r.json())).title, title);
    await page.evaluate(() => history.go(2));
    await page.getByLabel("글 제목").waitFor();
    assert.equal(await page.getByLabel("글 제목").inputValue(), title);
  });

  await step("browser Forward from a dirty editor saves before leaving", async () => {
    await page.getByRole("button", { name: "뒤로", exact: true }).click();
    await page.waitForURL(origin + "/");
    await page.evaluate(() => history.back());
    await page.getByLabel("글 제목").waitFor();
    const title = "앞으로가기 직전 편집도 보존";
    await page.getByLabel("글 제목").fill(title);
    await page.evaluate(() => history.forward());
    await page.getByLabel("글 제목").waitFor({ state: "detached" });
    await page.waitForURL(origin + "/");
    assert.equal((await page.request.get(`${origin}/api/drafts/${draftId}`).then(r => r.json())).title, title);
  });

  await step("native fragment entries do not corrupt multi-entry traversal distances", async () => {
    await page.goto(origin + "/");
    await page.locator(`a[href="/edit/${draftId}"]`).first().click();
    await page.getByLabel("글 제목").waitFor();
    await page.evaluate(() => {
      const anchor = document.createElement("a");
      anchor.href = "#history-fragment";
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
    });
    await page.waitForURL(`${origin}/edit/${draftId}#history-fragment`);
    await page.getByRole("button", { name: "뒤로", exact: true }).click();
    await page.waitForURL(origin + "/");
    await page.locator(`a[href="/edit/${draftId}"]`).first().click();
    await page.getByLabel("글 제목").waitFor();
    const title = "목차 방문 기록 뒤의 편집 보존";
    await page.getByLabel("글 제목").fill(title);
    await page.evaluate(() => history.go(-4));
    await page.getByLabel("글 제목").waitFor({ state: "detached" });
    await page.waitForURL(origin + "/");
    assert.equal((await page.request.get(`${origin}/api/drafts/${draftId}`).then(r => r.json())).title, title);
  });

  await step("a committed but unacknowledged save still blocks reload after reverting to baseline", async () => {
    await page.goto(`${origin}/edit/${draftId}`);
    await page.getByLabel("글 제목").waitFor();
    const baseline = await page.getByLabel("글 제목").inputValue();
    holdSaveResponse = true;
    saveResponseCommitted = false;
    await page.getByLabel("글 제목").fill("응답이 지연된 저장");
    await poll(() => saveResponseCommitted, "save did not reach the temporary database");
    await page.getByLabel("글 제목").fill(baseline);
    const dialogPromise = page.waitForEvent("dialog", { timeout: 5000 });
    const reload = page.reload({ timeout: 5000 }).catch(() => null);
    const dialog = await dialogPromise;
    assert.equal(dialog.type(), "beforeunload");
    await dialog.dismiss();
    await reload;
    assert.equal(await page.getByLabel("글 제목").inputValue(), baseline);
    holdSaveResponse = false;
    releaseSaveResponse?.();
    await waitForSave(page, "저장됨");
    assert.equal((await page.request.get(`${origin}/api/drafts/${draftId}`).then(r => r.json())).title, baseline);
  });

  await step("thumbnail completion cannot adopt another editor's content revision", async () => {
    await page.goto(`${origin}/edit/${draftId}`);
    await page.getByLabel("글 제목").waitFor();
    const localTitle = await page.getByLabel("글 제목").inputValue();
    thumbnailRevisionRace = true;
    await page.getByRole("button", { name: "다시 생성", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "이미지 생성 중 다른 본문 저장" }).waitFor();
    assert.equal(await page.getByLabel("글 제목").inputValue(), localTitle);
    await page.getByLabel("태그", { exact: true }).fill("로컬 편집 유지");
    await page.getByRole("button", { name: "저장", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "다른 저장이 먼저 반영" }).waitFor();
    assert.equal((await page.request.get(`${origin}/api/drafts/${draftId}`).then(r => r.json())).title, "다른 탭에서 저장한 최신 본문");
    thumbnailRevisionRace = false;
    page.once("dialog", dialog => { void dialog.accept(); });
    await page.reload();
    await page.getByLabel("글 제목").waitFor();
  });

  await step("thumbnail acknowledgement waits for this editor's delayed save response", async () => {
    await page.goto(`${origin}/edit/${draftId}`);
    await page.getByLabel("글 제목").waitFor();
    thumbnailOwnSaveRace = true;
    thumbnailRequestWaiting = false;
    await page.getByRole("button", { name: "다시 생성", exact: true }).click();
    await poll(() => thumbnailRequestWaiting, "thumbnail request did not start");
    holdSaveResponse = true;
    saveResponseCommitted = false;
    await page.getByLabel("글 제목").fill("이미지 생성 중 이 탭에서 저장한 제목");
    await poll(() => saveResponseCommitted, "local save was not committed");
    await page.getByRole("button", { name: "저장", exact: true }).click();
    const responsePromise = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === `/api/drafts/${draftId}/thumbnails`);
    releaseThumbnailResult?.();
    await (await responsePromise).finished();
    await delay(100);
    assert.equal(await page.getByRole("alert").filter({ hasText: "이미지 생성 중 다른 본문 저장" }).count(), 0);
    holdSaveResponse = false;
    releaseSaveResponse?.();
    await page.getByRole("button", { name: "다시 생성", exact: true }).waitFor();
    await page.getByRole("button", { name: "저장", exact: true }).waitFor();
    assert.equal((await page.request.get(`${origin}/api/drafts/${draftId}`).then(r => r.json())).selected_thumbnail_key, "main");
    thumbnailOwnSaveRace = false;
    const title = "이미지 응답 확인 후에도 충돌 없이 저장";
    await page.getByLabel("글 제목").fill(title);
    await waitForSave(page, "저장되지 않은 변경");
    await waitForSave(page, "저장됨");
    assert.equal((await page.request.get(`${origin}/api/drafts/${draftId}`).then(r => r.json())).title, title);
  });

  await step("leaving invalidates AI results before the final save and slow navigation", async () => {
    await page.goto(`${origin}/edit/${draftId}`);
    await page.getByLabel("본문 Markdown").waitFor();
    const body = await page.getByLabel("본문 Markdown").inputValue();
    await page.getByLabel("본문 Markdown").evaluate(element => {
      const textarea = element as HTMLTextAreaElement;
      textarea.focus();
      textarea.select();
    });
    assistRequested = false;
    await page.getByRole("button", { name: "쉽게", exact: true }).click();
    await poll(() => assistRequested, "assist request was not observed");
    const aborted = page.waitForEvent("requestfailed", { predicate: request => new URL(request.url()).pathname.endsWith("/assist"), timeout: 5000 });
    holdHomeNavigation = true;
    homeNavigationStarted = false;
    await page.getByRole("button", { name: "뒤로", exact: true }).click();
    try {
      await aborted;
      await poll(() => homeNavigationStarted, "destination transition was not delayed");
      releaseAssist?.();
      assert.equal(await page.getByLabel("본문 Markdown").inputValue(), body);
      assert.equal(await page.getByLabel("본문 Markdown").evaluate(element => Boolean(element.closest("[inert]"))), true);
    } finally {
      holdHomeNavigation = false;
      releaseHomeNavigation?.();
      releaseAssist?.();
    }
    await page.waitForURL(origin + "/");
    assert.equal((await page.request.get(`${origin}/api/drafts/${draftId}`).then(r => r.json())).body_md, body);
  });

  await step("cancelling a slow navigation back to this editor unlocks editing", async () => {
    await page.goto(`${origin}/edit/${draftId}`);
    await page.getByLabel("글 제목").waitFor();
    await page.evaluate(() => { window.location.hash = "cancel-navigation"; });
    await page.waitForURL(`${origin}/edit/${draftId}#cancel-navigation`);
    holdHomeNavigation = true;
    homeNavigationStarted = false;
    await page.getByRole("button", { name: "뒤로", exact: true }).click();
    try {
      await poll(() => homeNavigationStarted, "destination was not delayed");
      await page.evaluate(() => history.back());
      await page.waitForURL(`${origin}/edit/${draftId}`);
      await page.getByLabel("글 제목").fill("이동 취소 후 다시 편집");
    } finally {
      holdHomeNavigation = false;
      releaseHomeNavigation?.();
    }
    await waitForSave(page, "저장됨");
    assert.equal(new URL(page.url()).pathname, `/edit/${draftId}`);
    assert.equal((await page.request.get(`${origin}/api/drafts/${draftId}`).then(r => r.json())).title, "이동 취소 후 다시 편집");
  });

  await step("same-editor fragment traversal with a noncanonical ID unlocks editing", async () => {
    const editorUrl = `${origin}/edit/0${draftId}`;
    await page.goto(editorUrl);
    await page.getByLabel("글 제목").waitFor();
    await page.evaluate(() => { window.location.hash = "noncanonical"; });
    await page.waitForURL(editorUrl + "#noncanonical");
    await page.getByLabel("글 제목").fill("다른 URL 표기에서도 저장");
    const flushed = page.waitForResponse(response => response.request().method() === "PATCH" && new URL(response.url()).pathname === `/api/drafts/${draftId}`);
    await page.evaluate(() => history.back());
    await flushed;
    await page.waitForURL(editorUrl);
    await page.getByLabel("글 제목").fill("같은 편집 화면에서 계속 저장");
    await waitForSave(page, "저장되지 않은 변경");
    await waitForSave(page, "저장됨");
    assert.equal((await page.request.get(`${origin}/api/drafts/${draftId}`).then(r => r.json())).title, "같은 편집 화면에서 계속 저장");
  });

  await step("multiple action waiters share the latest draft save without self-conflicts", async () => {
    editorialFixture = { current: null, reviews: [], repair: null, job: null };
    editorialPollFails = false;
    editorialPollResult = { id: 789, status: "running", progress: null, result: null, error: null };
    await page.goto(`${origin}/edit/${draftId}`);
    await page.getByLabel("글 제목").waitFor();
    await page.locator("details").filter({ hasText: "독립 편집 평가 · 발행 필수 아님" }).locator("summary").click();
    await page.getByLabel("글 제목").fill("먼저 저장할 대기열 제목");
    await waitForSave(page, "자동 저장 중");
    await page.getByLabel("글 제목").fill("여러 작업이 공유할 최신 제목");
    const beforePatches = draftPatchRequests;
    const beforePosts = editorialPosts;
    await page.getByRole("button", { name: "독립 평가 실행", exact: true }).evaluate(element => {
      const button = element as HTMLButtonElement;
      button.click(); button.click(); button.click();
    });
    await poll(() => editorialPosts >= beforePosts + 3, "waiting actions did not resume");
    await waitForSave(page, "저장됨");
    assert.equal(draftPatchRequests, beforePatches + 1, "waiters created redundant or concurrent saves");
    assert.equal((await page.request.get(`${origin}/api/drafts/${draftId}`).then(r => r.json())).title, "여러 작업이 공유할 최신 제목");
  });

  for (const mode of ["all", "single"]) {
    await step(`failed ${mode} regeneration keeps the retained image visible without claiming success`, async () => {
      const connection = new Database(path.join(dataDir!, "studio.db"));
      connection.prepare("UPDATE drafts SET selected_thumbnail_key = 'main' WHERE id = ?").run(draftId);
      connection.close();
      await page.goto(`${origin}/edit/${draftId}`);
      const image = page.locator('[data-article-image="main"] img');
      await image.waitFor();
      const source = await image.getAttribute("src");
      retainThumbnailFailure = true;
      if (mode === "all") await page.getByRole("button", { name: "다시 생성", exact: true }).click();
      else await page.getByRole("button", { name: /대표.*다시 생성/ }).click();
      await page.getByText("이전 이미지를 유지합니다.", { exact: false }).waitFor();
      assert.equal(await image.getAttribute("src"), source);
      retainThumbnailFailure = false;
    });
  }

  await step("route not-found boundaries", async () => {
    await page.goto(`${origin}/edit/999999999`);
    await page.getByRole("heading", { name: "초안을 찾을 수 없습니다" }).waitFor();

    await page.goto(`${origin}/smoke-route-that-does-not-exist`);
    await page.getByRole("heading", { name: "페이지를 찾을 수 없습니다" }).waitFor();
  });

  assert.deepEqual(networkViolations, [], `requests escaped isolated server/mocks: ${networkViolations.join(", ")}`);
  const serverViolations = await readFile(path.join(dataDir, "blocked-network.log"), "utf8").catch(error => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  assert.equal(serverViolations, "", "test server attempted an external service call");
  console.log(process.argv.includes("--history-only") ? "History browser smoke test passed." : "Browser smoke test passed.");
}

async function seedDatabase(directory: string): Promise<number> {
  const { db, closeDb } = await import("../src/lib/db");
  const connection = db();
  const topic = connection
    .prepare(
      "INSERT INTO topics (title, keyword, category, status) VALUES (?, ?, ?, 'review')"
    )
    .run("스모크 테스트 주제", "스모크 테스트", "테스트");
  const draft = connection
    .prepare(
      `INSERT INTO drafts
         (topic_id, title, body_md, tags, meta_description, tistory_category, revision)
       VALUES (?, ?, ?, ?, ?, ?, 0)`
    )
    .run(
      Number(topic.lastInsertRowid),
      "스모크 테스트 초안",
      "테스트 본문입니다.\n\n" + ["첫 번째 섹션", "두 번째 섹션", "세 번째 섹션", "네 번째 섹션", "마지막 섹션"].map((title) => `## ${title}\n\n브라우저 접근성 검증용 본문입니다.`).join("\n\n") + "\n\n## 함께 보면 좋은 글\n\n관련 글 목록입니다.",
      "테스트,브라우저",
      "브라우저 스모크 테스트를 위한 메타 설명입니다.",
      "테스트"
    );
  const draftId = Number(draft.lastInsertRowid);
  const payload = {
    slots: ["main", "body1", "body2", "outro"].map((key) => (
      {
        key,
        modelTag: "gpt-image-2",
        status: "done",
        candidate: {
          id: `smoke-${key}`,
          source: "azure-openai-2",
          modelTag: "gpt-image-2",
          url: `/api/drafts/${draftId}/thumbnails/${key}?v=smoke`,
          altText: `smoke ${key} "<&`,
          ext: "jpg",
        },
      }
    )),
    generatedAt: new Date().toISOString(),
  };
  connection
    .prepare("INSERT INTO draft_thumbnails (draft_id, payload) VALUES (?, ?)")
    .run(draftId, JSON.stringify(payload));
  const diagnosticsDir = path.join(directory, "failures", "smoke-diagnostic");
  await mkdir(diagnosticsDir, { recursive: true });
  await writeFile(path.join(diagnosticsDir, "page.html"), '<!doctype html><script>document.documentElement.setAttribute("data-diagnostic-script", "executed");fetch("/api/diagnostic-script-probe")</script>');
  diagnosticFailureId = Number(connection.prepare("INSERT INTO publish_failures (draft_id, topic_id, error, diagnostics_dir) VALUES (?, ?, 'synthetic diagnostic', ?)").run(draftId, Number(topic.lastInsertRowid), diagnosticsDir).lastInsertRowid);
  closeDb();
  assert.equal(path.dirname(path.join(directory, "studio.db")), directory);
  return draftId;
}

function startServer(
  port: number,
  directory: string,
  nextDistDir: string,
  tsconfigPath: string,
  command: "dev" | "build" | "start" = "dev"
): ChildProcess {
  const nextBin = path.join(ROOT, "node_modules", "next", "dist", "bin", "next");
  const child = spawn(process.execPath, [nextBin, command, ...(command === "build" ? [] : ["-H", HOST, "-p", String(port)])], {
    cwd: ROOT,
    detached: process.platform !== "win32",
    env: {
      ...isolatedTestEnv(directory),
      NODE_ENV: command === "dev" ? "test" : "production",
      TISTORY_DATA_DIR: directory,
      TISTORY_E2E_DIST_DIR: nextDistDir,
      TISTORY_E2E_TSCONFIG: tsconfigPath,
      NODE_OPTIONS: `--import=${pathToFileURL(path.join(ROOT, "scripts/test-network-guard.mjs")).href}`,
      TISTORY_TEST_NETWORK_LOG: path.join(directory, "blocked-network.log"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const capture = (chunk: Buffer) => {
    serverLogs = `${serverLogs}${chunk.toString()}`.slice(-12_000);
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  return child;
}

async function waitForServer(url: string) {
  const deadline = Date.now() + SERVER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (server?.exitCode !== null) throw new Error(`Next server exited early.\n${serverLogs}`);
    try {
      const response = await fetch(url);
      if (response.status < 500) return;
    } catch {
      // Server is still starting.
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for Next server.\n${serverLogs}`);
}

async function availablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = createServer();
    socket.once("error", reject);
    socket.listen(0, HOST, () => {
      const address = socket.address();
      assert(address && typeof address !== "string");
      const port = address.port;
      socket.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function ensureChromiumInstalled() {
  try {
    await access(chromium.executablePath());
  } catch {
    throw new Error("Playwright Chromium is not installed. Run: npx playwright install chromium");
  }
}

async function isFocused(locator: Locator): Promise<boolean> {
  return locator.evaluate((element) => document.activeElement === element);
}

async function waitForText(locator: Locator, text: string) {
  await poll(
    async () => Boolean((await locator.textContent())?.includes(text)),
    `status did not contain: ${text}`
  );
}

async function waitForAttribute(
  locator: Locator,
  name: string,
  value: string
) {
  await poll(
    async () => (await locator.getAttribute(name)) === value,
    `${name} did not become ${value}`
  );
}

async function waitForSave(page: Page, text: string) {
  await waitForText(page.locator('[role="status"][aria-live="polite"]'), text);
}

async function poll(check: () => boolean | Promise<boolean>, message: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error(message);
}

async function step(name: string, action: () => Promise<void>) {
  if (process.argv.includes("--history-only") && !historyScenarios) return;
  await action();
  console.log(`ok - ${name}`);
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function cleanup() {
  if (cleaningUp) return;
  cleaningUp = true;
  await browser?.close().catch(() => {});
  browser = null;
  await stopServer(server);
  server = null;
  const nextEnvPath = path.join(ROOT, "next-env.d.ts");
  const currentNextEnv = await readFile(nextEnvPath, "utf8").catch(() => null);
  // Another dev server may have regenerated this file; restore only our own import.
  if (distDir && currentNextEnv?.includes(`./${distDir}/`)) {
    if (originalNextEnv === null) await rm(nextEnvPath, { force: true });
    else await writeFile(nextEnvPath, originalNextEnv);
  }
  if (dataDir) await rm(dataDir, { recursive: true, force: true }).catch(() => {});
  dataDir = null;
  if (distDir) await rm(path.join(ROOT, distDir), { recursive: true, force: true }).catch(() => {});
  distDir = null;
  if (smokeTsconfig) await rm(path.join(ROOT, smokeTsconfig), { force: true }).catch(() => {});
  smokeTsconfig = null;
}

async function stopServer(child: ChildProcess | null) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  try {
    if (process.platform === "win32") child.kill("SIGTERM");
    else process.kill(-child.pid!, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  if (await Promise.race([exited.then(() => true), delay(5_000).then(() => false)])) return;
  try {
    if (process.platform === "win32") child.kill("SIGKILL");
    else process.kill(-child.pid!, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
  await exited;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void cleanup().finally(() => process.exit(128 + (signal === "SIGINT" ? 2 : 15)));
  });
}

main()
  .catch((error) => {
    console.error(error);
    if (serverLogs) console.error(`Next server output:\n${serverLogs}`);
    process.exitCode = 1;
  })
  .finally(cleanup);
