import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { writeValidThumbnail } from "./thumbnail-test-utils";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-publish-api-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let runRoute: typeof import("../src/app/api/publish/run/route");
let activeRoute: typeof import("../src/app/api/publish/batches/active/route");
let detailRoute: typeof import("../src/app/api/publish/batches/[jobId]/route");
let cancelRoute: typeof import("../src/app/api/publish/batches/[jobId]/cancel/route");

before(async () => {
  dbMod = await import("../src/lib/db");
  runRoute = await import("../src/app/api/publish/run/route");
  activeRoute = await import("../src/app/api/publish/batches/active/route");
  detailRoute = await import("../src/app/api/publish/batches/[jobId]/route");
  cancelRoute = await import("../src/app/api/publish/batches/[jobId]/cancel/route");
  // 발행 라우트는 현재 코드로 도는 워커가 있어야 배치를 받는다(옛 워커 차단 가드).
  // 테스트에는 실제 워커가 없으므로 heartbeat을 흉내내 통과시킨다.
  fakeRunningWorker();
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("publish batch APIs", () => {
  it("enqueues, hydrates, details, and cancels a durable batch", async () => {
    const draftId = insertReadyDraft();
    await writeValidThumbnail(tmpDir, draftId);
    const run = await runRoute.POST();
    assert.equal(run.status, 202);
    const created = (await run.json()) as { batch: { id: number; items: { status: string }[] } };
    assert.equal(created.batch.items[0].status, "pending");

    const active = await activeRoute.GET();
    assert.equal(active.status, 200);
    assert.equal(((await active.json()) as { batch: { id: number } }).batch.id, created.batch.id);

    const detail = await detailRoute.GET(new Request("http://localhost"), {
      params: Promise.resolve({ jobId: String(created.batch.id) }),
    });
    assert.equal(detail.status, 200);

    const cancelled = await cancelRoute.POST(new Request("http://localhost", { method: "POST" }), {
      params: Promise.resolve({ jobId: String(created.batch.id) }),
    });
    assert.equal(cancelled.status, 202);
    const body = (await cancelled.json()) as { cancellation: string; batch: { status: string; items: { status: string }[] } };
    assert.equal(body.cancellation, "cancelled");
    assert.equal(body.batch.status, "cancelled");
    assert.equal(body.batch.items[0].status, "cancelled");
    assert.equal((await activeRoute.GET().then((response) => response.json()) as { batch: null }).batch, null);
  });

  it("refuses to enqueue when no worker is running", async () => {
    // 옛/죽은 워커가 배치를 조용히 삼키는 사고(2026-07-31)를 막는 가드.
    fs.rmSync(path.join(tmpDir, "runtime", "worker-status.json"), { force: true });
    try {
      const response = await runRoute.POST();
      assert.equal(response.status, 409);
      const body = (await response.json()) as { code: string; error: string };
      assert.equal(body.code, "worker_not_running");
      assert.match(body.error, /npm run studio/);
    } finally {
      fakeRunningWorker();
    }
  });

  it("refuses to enqueue when the running worker predates the code", async () => {
    const dir = path.join(tmpDir, "runtime");
    const now = Date.now();
    fs.writeFileSync(
      path.join(dir, "worker-status.json"),
      JSON.stringify({
        version: 1,
        owner: "test:1",
        pid: process.pid,
        // 오래 전에 뜬 워커 = 그 뒤 고친 코드를 모른다 → 재시작 전까지 발행 금지.
        startedAt: new Date(now - 30 * 86_400_000).toISOString(),
        heartbeatAt: new Date(now).toISOString(),
        stoppedAt: null,
      })
    );
    try {
      const response = await runRoute.POST();
      assert.equal(response.status, 409);
      const body = (await response.json()) as { code: string; error: string };
      assert.equal(body.code, "worker_stale");
      assert.match(body.error, /studio:stop/);
    } finally {
      fakeRunningWorker();
    }
  });

  it("returns 404 for unknown detail and cancellation", async () => {
    const context = { params: Promise.resolve({ jobId: "99999" }) };
    assert.equal((await detailRoute.GET(new Request("http://localhost"), context)).status, 404);
    assert.equal((await cancelRoute.POST(new Request("http://localhost", { method: "POST" }), context)).status, 404);
  });

  it("returns 400 for invalid batch paths", async () => {
    for (const jobId of ["abc", "0", "-1", "1.5"]) {
      const context = { params: Promise.resolve({ jobId }) };
      const detail = await detailRoute.GET(new Request("http://localhost"), context);
      assert.equal(detail.status, 400);
      assert.equal((await detail.json() as { error: string }).error, "invalid_job_id");
      const cancelled = await cancelRoute.POST(new Request("http://localhost", { method: "POST" }), context);
      assert.equal(cancelled.status, 400);
    }
  });
});

// 워커가 "지금 코드로 방금 떴다"고 보이게 worker-status.json을 쓴다.
// 기동 시각을 미래로 두면 어떤 소스 파일보다 새로워 freshness가 fresh로 판정된다.
function fakeRunningWorker() {
  const dir = path.join(tmpDir, "runtime");
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  fs.writeFileSync(
    path.join(dir, "worker-status.json"),
    JSON.stringify({
      version: 1,
      owner: "test:1",
      pid: process.pid,
      startedAt: new Date(now + 60_000).toISOString(),
      heartbeatAt: new Date(now).toISOString(),
      stoppedAt: null,
    })
  );
}

function insertReadyDraft() {
  const conn = dbMod.db();
  const topic = conn.prepare(
    "INSERT INTO topics (title, keyword, category, difficulty, status) VALUES (?, ?, 'AI', 1, 'ready')"
  ).run("테스트 키워드 실전 예약 발행 완전 가이드", "테스트 키워드");
  const paragraph = "테스트 키워드를 활용한 예약 발행은 준비와 검증을 나누어 진행해야 안전합니다. 실제 운영에서 확인할 항목과 실패를 줄이는 방법을 구체적인 예시로 설명합니다.";
  const body = [paragraph, "- [ ] 확인 A", "- [ ] 확인 B", ...[1, 2, 3, 4].flatMap((i) => [`## 단계 ${i}`, ...Array(6).fill(`${paragraph} ${paragraph}`)])].join("\n\n");
  const draft = conn.prepare(
    `INSERT INTO drafts
       (topic_id, title, body_md, tags, meta_description, selected_thumbnail_key, tistory_category)
     VALUES (?, ?, ?, '테스트,키워드,예약,가이드', ?, 'main', 'AI')`
  ).run(
    topic.lastInsertRowid,
    "테스트 키워드 실전 예약 발행 완전 가이드",
    body,
    "테스트 키워드 예약 발행 과정을 안전하고 정확하게 운영하기 위한 실전 설명을 단계별로 제공합니다."
  );
  return Number(draft.lastInsertRowid);
}
