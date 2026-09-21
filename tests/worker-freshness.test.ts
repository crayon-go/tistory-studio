import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-worker-freshness-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let freshnessMod: typeof import("../src/lib/worker-freshness");
let runtimeMod: typeof import("../src/lib/runtime-status");
let dbMod: typeof import("../src/lib/db");

// 워커가 쓰는 코드가 사는 가짜 저장소를 만든다.
function makeRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-repo-"));
  fs.mkdirSync(path.join(repo, "src", "lib"), { recursive: true });
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "lib", "publish-worker.ts"), "// stub");
  fs.writeFileSync(path.join(repo, "scripts", "worker.ts"), "// stub");
  return repo;
}

function touch(file: string, whenMs: number): void {
  const seconds = whenMs / 1000;
  fs.utimesSync(file, seconds, seconds);
}

// worker-status.json을 직접 써서 "실행 중인 워커"를 흉내낸다.
function writeWorkerStatus(startedAtMs: number, heartbeatAtMs: number): void {
  const dir = runtimeMod.runtimeDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "worker-status.json"),
    JSON.stringify({
      version: 1,
      owner: "test:1",
      pid: 4242,
      startedAt: new Date(startedAtMs).toISOString(),
      heartbeatAt: new Date(heartbeatAtMs).toISOString(),
      stoppedAt: null,
    })
  );
}

before(async () => {
  dbMod = await import("../src/lib/db");
  runtimeMod = await import("../src/lib/runtime-status");
  freshnessMod = await import("../src/lib/worker-freshness");
});

beforeEach(() => {
  fs.rmSync(runtimeMod.runtimeDir(), { recursive: true, force: true });
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("worker freshness", () => {
  it("reports fresh when the worker started after the newest source change", () => {
    const repo = makeRepo();
    const now = Date.UTC(2026, 6, 31, 10, 0, 0);
    touch(path.join(repo, "src", "lib", "publish-worker.ts"), now - 600_000);
    touch(path.join(repo, "scripts", "worker.ts"), now - 600_000);
    writeWorkerStatus(now - 60_000, now);

    const result = freshnessMod.checkWorkerFreshness({ cwd: repo, nowMs: now });
    assert.equal(result.state, "fresh");
    assert.equal(result.workerPid, 4242);
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("reports stale when source is newer than the running worker", () => {
    // 실제 사고 재현: 07-27에 뜬 워커가 07-30에 고친 코드를 모르고 계속 돈다.
    const repo = makeRepo();
    const now = Date.UTC(2026, 6, 31, 10, 0, 0);
    const startedAt = now - 4 * 86_400_000;
    writeWorkerStatus(startedAt, now);
    touch(path.join(repo, "scripts", "worker.ts"), startedAt - 600_000);
    touch(path.join(repo, "src", "lib", "publish-worker.ts"), now - 86_400_000);

    const result = freshnessMod.checkWorkerFreshness({ cwd: repo, nowMs: now });
    assert.equal(result.state, "stale");
    assert.match(result.newestFile ?? "", /publish-worker\.ts$/);
    assert.match(result.detail, /재시작/);
    assert.match(result.detail, /studio:stop/);
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("ignores the supervisor script so web-only edits do not block publishing", () => {
    const repo = makeRepo();
    const now = Date.UTC(2026, 6, 31, 10, 0, 0);
    touch(path.join(repo, "src", "lib", "publish-worker.ts"), now - 600_000);
    touch(path.join(repo, "scripts", "worker.ts"), now - 600_000);
    writeWorkerStatus(now - 60_000, now);
    // 슈퍼바이저는 워커가 import하지 않으므로 수정돼도 stale이 아니다.
    fs.writeFileSync(path.join(repo, "scripts", "studio.mjs"), "// edited");
    touch(path.join(repo, "scripts", "studio.mjs"), now);

    assert.equal(freshnessMod.checkWorkerFreshness({ cwd: repo, nowMs: now }).state, "fresh");
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("detects nested worker source changes within src/lib", () => {
    const repo = makeRepo();
    try {
      const now = Date.UTC(2026, 6, 31, 10, 0, 0);
      touch(path.join(repo, "src/lib/publish-worker.ts"), now - 600_000);
      touch(path.join(repo, "scripts/worker.ts"), now - 600_000);
      fs.mkdirSync(path.join(repo, "src/lib/nested"));
      const nested = path.join(repo, "src/lib/nested/processor.ts");
      fs.writeFileSync(nested, "// changed");
      touch(nested, now);
      writeWorkerStatus(now - 60_000, now);
      const result = freshnessMod.checkWorkerFreshness({ cwd: repo, nowMs: now });
      assert.equal(result.state, "stale");
      assert.equal(result.newestFile, path.join("src", "lib", "nested", "processor.ts"));
    } finally { fs.rmSync(repo, { recursive: true, force: true }); }
  });

  it("ignores unrelated roots, non-source files, and nested scripts", () => {
    const repo = makeRepo();
    try {
      const now = Date.UTC(2026, 6, 31, 10, 0, 0);
      touch(path.join(repo, "src/lib/publish-worker.ts"), now - 600_000);
      touch(path.join(repo, "scripts/worker.ts"), now - 600_000);
      for (const relative of ["build/output.ts", "tests/case.ts", "docs/guide.ts", "src/app/page.tsx", "scripts/editor-smoke.ts", "scripts/content-canary.ts", "scripts/nested/helper.ts", "src/lib/notes.json"]) {
        const file = path.join(repo, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "unrelated");
        touch(file, now);
      }
      writeWorkerStatus(now - 60_000, now);
      assert.equal(freshnessMod.checkWorkerFreshness({ cwd: repo, nowMs: now }).state, "fresh");
    } finally { fs.rmSync(repo, { recursive: true, force: true }); }
  });

  it("detects changes to the worker environment loader", () => {
    const repo = makeRepo();
    try {
      const now = Date.UTC(2026, 6, 31, 10, 0, 0);
      touch(path.join(repo, "src/lib/publish-worker.ts"), now - 600_000);
      touch(path.join(repo, "scripts/worker.ts"), now - 600_000);
      fs.writeFileSync(path.join(repo, "envConfig.ts"), "// changed loader");
      touch(path.join(repo, "envConfig.ts"), now);
      writeWorkerStatus(now - 60_000, now);
      const result = freshnessMod.checkWorkerFreshness({ cwd: repo, nowMs: now });
      assert.equal(result.state, "stale");
      assert.equal(result.newestFile, "envConfig.ts");
    } finally { fs.rmSync(repo, { recursive: true, force: true }); }
  });

  it("reports not_running when there is no worker heartbeat", () => {
    const repo = makeRepo();
    const now = Date.UTC(2026, 6, 31, 10, 0, 0);
    const result = freshnessMod.checkWorkerFreshness({ cwd: repo, nowMs: now });
    assert.equal(result.state, "not_running");
    assert.match(result.detail, /npm run studio/);
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("reports not_running when the heartbeat is stale", () => {
    const repo = makeRepo();
    const now = Date.UTC(2026, 6, 31, 10, 0, 0);
    // heartbeat이 45초 넘게 끊기면 워커가 죽은 것으로 본다(runtime-status 기준).
    writeWorkerStatus(now - 600_000, now - 300_000);
    const result = freshnessMod.checkWorkerFreshness({ cwd: repo, nowMs: now });
    assert.equal(result.state, "not_running");
    assert.match(result.detail, /heartbeat/);
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("does not block when source mtimes cannot be read", () => {
    const now = Date.UTC(2026, 6, 31, 10, 0, 0);
    writeWorkerStatus(now - 60_000, now);
    // 존재하지 않는 저장소 → 판정 근거 없음. 막지 않는다(오탐 방지).
    const result = freshnessMod.checkWorkerFreshness({ cwd: path.join(tmpDir, "nope"), nowMs: now });
    assert.equal(result.state, "unknown");
  });
});
