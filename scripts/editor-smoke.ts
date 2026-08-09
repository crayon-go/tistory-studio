import assert from "node:assert/strict";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import Database from "better-sqlite3";
import { chromium, type Browser, type Locator, type Page } from "playwright";

const HOST = "127.0.0.1";
const ROOT = process.cwd();
const SERVER_TIMEOUT_MS = 60_000;

let browser: Browser | null = null;
let server: ChildProcess | null = null;
let dataDir: string | null = null;
let distDir: string | null = null;
let smokeTsconfig: string | null = null;
let serverLogs = "";
let cleaningUp = false;

async function main() {
  const port = await availablePort();
  const origin = `http://${HOST}:${port}`;
  dataDir = await mkdtemp(path.join(os.tmpdir(), "tistory-editor-smoke-"));
  distDir = `.next-editor-smoke-${process.pid}`;
  smokeTsconfig = `.tsconfig-editor-smoke-${process.pid}.json`;
  await writeFile(
    path.join(ROOT, smokeTsconfig),
    `${JSON.stringify({ extends: "./tsconfig.json" }, null, 2)}\n`
  );
  process.env.TISTORY_DATA_DIR = dataDir;
  const draftId = await seedDatabase(dataDir);

  await ensureChromiumInstalled();
  server = startServer(port, dataDir, distDir, smokeTsconfig);
  await waitForServer(`${origin}/edit/${draftId}`);

  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ acceptDownloads: true });
  const networkViolations: string[] = [];

  page.on("request", (request) => {
    const url = new URL(request.url());
    if ((url.protocol === "http:" || url.protocol === "https:") && !isLoopback(url)) {
      networkViolations.push(request.url());
    }
  });
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if ((url.protocol === "http:" || url.protocol === "https:") && !isLoopback(url)) {
      networkViolations.push(request.url());
      await route.abort("blockedbyclient");
      return;
    }
    if (
      request.method() === "PATCH" &&
      url.origin === origin &&
      url.pathname === `/api/drafts/${draftId}`
    ) {
      await delay(500);
    }
    await route.continue();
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

  await step("thumbnail controls and lightbox keyboard behavior", async () => {
    assert.equal(await page.locator("button button").count(), 0, "buttons must not be nested");

    const zoom = page.getByRole("button", { name: "메인 이미지 확대" });
    const download = page.getByRole("button", { name: "메인 이미지 다운로드" });
    await zoom.waitFor({ state: "visible" });
    assert.equal(await download.count(), 1);

    const downloadEvent = page.waitForEvent("download");
    await download.click();
    await downloadEvent;

    const selected = page.locator('button[aria-pressed]');
    assert.equal(await selected.getAttribute("aria-pressed"), "false");

    await zoom.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "메인 이미지 미리보기" });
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
  });

  await step("autosave status and persistence", async () => {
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

  await step("route not-found boundaries", async () => {
    await page.goto(`${origin}/edit/999999999`);
    await page.getByRole("heading", { name: "초안을 찾을 수 없습니다" }).waitFor();

    await page.goto(`${origin}/smoke-route-that-does-not-exist`);
    await page.getByRole("heading", { name: "페이지를 찾을 수 없습니다" }).waitFor();
  });

  assert.deepEqual(networkViolations, [], `non-loopback requests observed: ${networkViolations.join(", ")}`);
  console.log("Browser smoke test passed.");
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
      "테스트 본문입니다.\n\n## 첫 번째 섹션\n\n브라우저 접근성 검증용 본문입니다.",
      "테스트,브라우저",
      "브라우저 스모크 테스트를 위한 메타 설명입니다.",
      "테스트"
    );
  const draftId = Number(draft.lastInsertRowid);
  const payload = {
    slots: [
      {
        key: "main",
        modelTag: "gpt-image-2",
        status: "done",
        candidate: {
          id: "smoke-main",
          source: "azure-openai-2",
          modelTag: "gpt-image-2",
          url: "/next.svg",
          ext: "jpg",
        },
      },
    ],
    generatedAt: new Date().toISOString(),
  };
  connection
    .prepare("INSERT INTO draft_thumbnails (draft_id, payload) VALUES (?, ?)")
    .run(draftId, JSON.stringify(payload));
  closeDb();
  assert.equal(path.dirname(path.join(directory, "studio.db")), directory);
  return draftId;
}

function startServer(
  port: number,
  directory: string,
  nextDistDir: string,
  tsconfigPath: string
): ChildProcess {
  const nextBin = path.join(ROOT, "node_modules", "next", "dist", "bin", "next");
  const child = spawn(process.execPath, [nextBin, "dev", "-H", HOST, "-p", String(port)], {
    cwd: ROOT,
    detached: process.platform !== "win32",
    env: {
      ...process.env,
      TISTORY_DATA_DIR: directory,
      TISTORY_E2E_DIST_DIR: nextDistDir,
      TISTORY_E2E_TSCONFIG: tsconfigPath,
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

function isLoopback(url: URL): boolean {
  return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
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
