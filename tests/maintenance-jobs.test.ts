import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-maintenance-jobs-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let jobs: typeof import("../src/lib/jobs");
let worker: typeof import("../src/lib/job-worker");
let maintenance: typeof import("../src/lib/maintenance-jobs");
let topicsRoute: typeof import("../src/app/api/topics/route");
let verifyRoute: typeof import("../src/app/api/ops/verify-published/route");

before(async () => {
  dbMod = await import("../src/lib/db");
  jobs = await import("../src/lib/jobs");
  worker = await import("../src/lib/job-worker");
  maintenance = await import("../src/lib/maintenance-jobs");
  topicsRoute = await import("../src/app/api/topics/route");
  verifyRoute = await import("../src/app/api/ops/verify-published/route");
});

beforeEach(() => {
  const conn = dbMod.db();
  conn.exec(`
    DELETE FROM jobs;
    DELETE FROM strategy_measurements;
    DELETE FROM posts;
    DELETE FROM drafts;
    DELETE FROM topics;
  `);
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("maintenance scheduling", () => {
  it("enqueues both jobs at startup and deduplicates interval ticks", async () => {
    const controller = new AbortController();
    const stop = maintenance.startMaintenanceScheduler(controller.signal, {
      publishIntervalMs: 5,
      strategyIntervalMs: 7,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    stop();

    const rows = dbMod.db()
      .prepare("SELECT type, status, COUNT(*) AS count FROM jobs GROUP BY type, status ORDER BY type")
      .all() as { type: string; status: string; count: number }[];
    assert.deepEqual(rows, [
      { type: "publish.verify", status: "pending", count: 1 },
      { type: "rewrite.measure", status: "pending", count: 1 },
      { type: "strategy.measure", status: "pending", count: 1 },
    ]);
  });

  it("keeps the explicit publish verification API functional through the queue", async () => {
    const first = await verifyRoute.POST();
    const firstBody = (await first.json()) as { queued: boolean; jobId: number };
    const duplicate = await verifyRoute.POST();
    const duplicateBody = (await duplicate.json()) as { queued: boolean; jobId: number };
    assert.equal(first.status, 202);
    assert.equal(firstBody.queued, true);
    assert.equal(duplicate.status, 200);
    assert.equal(duplicateBody.queued, false);
    assert.equal(duplicateBody.jobId, firstBody.jobId);
  });

  it("runs publish verification with progress through the generic worker", async () => {
    maintenance.enqueuePublishVerification(0);
    const handler = maintenance.createPublishVerificationHandler({
      isGscAuthorized: () => true,
      measure: async () => ({ checked: 0, measured: 0, remaining: 0 }),
      verify: async (_conn, limit, options) => {
        assert.ok(options);
        assert.equal(limit, 20);
        assert.equal(options.signal?.aborted, false);
        options.onProgress?.(1, 2, "first");
        options.onProgress?.(2, 2, "done");
        return {
          checked: 2,
          verified: 1,
          remaining: 1,
          urlsBackfilled: 0,
          indexRequested: 0,
          naverIndexRequested: 0,
        };
      },
    });
    assert.equal(await worker.runWorkerOnce({ owner: "maintenance-test", handlers: { "publish.verify": handler } }), true);
    const row = dbMod.db().prepare("SELECT status, progress, result FROM jobs WHERE type = 'publish.verify'").get() as {
      status: string;
      progress: string;
      result: string;
    };
    assert.equal(row.status, "succeeded");
    assert.deepEqual(JSON.parse(row.progress), { percent: 100, message: "발행 확인 완료" });
    assert.equal(JSON.parse(row.result).verified, 1);
  });

  it("completes strategy measurement safely when GSC is disconnected", async () => {
    maintenance.enqueueStrategyMeasurement(0);
    const handler = maintenance.createStrategyMeasurementHandler({
      isGscAuthorized: () => false,
      measure: async () => {
        throw new Error("must not run");
      },
      verify: async () => ({
        checked: 0,
        verified: 0,
        remaining: 0,
        urlsBackfilled: 0,
        indexRequested: 0,
        naverIndexRequested: 0,
      }),
    });
    await worker.runWorkerOnce({ owner: "maintenance-test", handlers: { "strategy.measure": handler } });
    const row = dbMod.db().prepare("SELECT status, result FROM jobs WHERE type = 'strategy.measure'").get() as {
      status: string;
      result: string;
    };
    assert.equal(row.status, "succeeded");
    assert.equal(JSON.parse(row.result).skipped, "gsc_not_authorized");
  });

  it("cooperatively cancels a running maintenance handler", async () => {
    const queued = maintenance.enqueuePublishVerification(0).job;
    let started!: () => void;
    const didStart = new Promise<void>((resolve) => { started = resolve; });
    const handler = maintenance.createPublishVerificationHandler({
      isGscAuthorized: () => true,
      measure: async () => ({ checked: 0, measured: 0, remaining: 0 }),
      verify: async (_conn, _limit, options) => {
        assert.ok(options);
        started();
        await new Promise<void>((_resolve, reject) => {
          options.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
        });
        throw new Error("unreachable");
      },
    });
    const running = worker.runWorkerOnce({
      owner: "maintenance-test",
      handlers: { "publish.verify": handler },
      heartbeatMs: 5,
      leaseMs: 1_000,
    });
    await didStart;
    assert.equal(jobs.requestJobCancellation(queued.id, "test cancel"), "requested");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await running;
    assert.equal(jobs.getJob(queued.id)?.status, "cancelled");
  });
});

describe("topics GET", () => {
  it("is read-only and does not verify or measure scheduled posts", async () => {
    const conn = dbMod.db();
    const topic = conn.prepare("INSERT INTO topics (title, category, status) VALUES ('pure read', 'AI', 'scheduled')").run();
    const draft = conn.prepare("INSERT INTO drafts (topic_id, title) VALUES (?, 'draft')").run(topic.lastInsertRowid);
    conn.prepare(
      `INSERT INTO posts (draft_id, tistory_url, scheduled_at, published_at)
       VALUES (?, 'https://example.test/post', datetime('now', '-1 day'), NULL)`
    ).run(draft.lastInsertRowid);

    const response = await topicsRoute.GET();
    assert.equal(response.status, 200);
    const persisted = conn.prepare("SELECT status FROM topics WHERE id = ?").get(topic.lastInsertRowid) as { status: string };
    assert.equal(persisted.status, "scheduled");
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM strategy_measurements").get() as { count: number }).count, 0);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM jobs").get() as { count: number }).count, 0);
  });
});
