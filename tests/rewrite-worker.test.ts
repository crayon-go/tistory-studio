import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-rewrite-worker-"));
process.env.TISTORY_DATA_DIR = tmpDir;
process.env.TISTORY_BLOG_URL = "https://example.tistory.com";

let dbMod: typeof import("../src/lib/db");
let jobs: typeof import("../src/lib/jobs");
let rewriteJobs: typeof import("../src/lib/rewrite-jobs");
let worker: typeof import("../src/lib/job-worker");
let rewriteWorker: typeof import("../src/lib/rewrite-worker");

before(async () => {
  dbMod = await import("../src/lib/db");
  jobs = await import("../src/lib/jobs");
  rewriteJobs = await import("../src/lib/rewrite-jobs");
  worker = await import("../src/lib/job-worker");
  rewriteWorker = await import("../src/lib/rewrite-worker");
});

beforeEach(() => {
  dbMod.db().exec(`
    DELETE FROM job_resource_leases;
    DELETE FROM rewrite_apply_attempts;
    DELETE FROM jobs;
    DELETE FROM content_refresh_tasks;
    DELETE FROM content_refresh_history;
    DELETE FROM usage_events;
  `);
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("durable rewrite workers", () => {
  it("rejects a stale foreign suggestion before page, GSC or paid model calls", async () => {
    const taskId = insertTask();
    const queued = rewriteJobs.enqueueRewriteSuggest(taskId, null);
    dbMod.db().prepare("UPDATE content_refresh_tasks SET page = 'https://foreign.example.test/123' WHERE id = ?").run(taskId);
    let calls = 0;
    const unexpected = () => { calls++; throw new Error("unexpected dependency call"); };
    const handler = rewriteWorker.createRewriteSuggestHandler(dependencies({
      fetchPost: unexpected, queryPage: unexpected, suggest: unexpected, isGscAuthorized: unexpected, usage: unexpected,
    }));
    await worker.runWorkerOnce({ owner: "ownership-test", handlers: { "rewrite.suggest": handler } });
    assert.equal(calls, 0);
    assert.equal(jobs.getJob(queued.job.id)?.status, "failed");
    assert.match(jobs.getJob(queued.job.id)?.error ?? "", /configured TISTORY_BLOG_URL/);
    assert.deepEqual(dbMod.db().prepare("SELECT suggestion_revision FROM content_refresh_tasks WHERE id = ?").get(taskId), { suggestion_revision: 0 });
  });

  for (const [page, postId] of [["https://foreign.example.test/123", 123], ["https://example.tistory.com/123", 456]] as const) {
    it(`rejects persisted apply target ${page} with ID ${postId} before browser dispatch`, async () => {
      const queued = rewriteJobs.enqueueRewriteApply(insertTask(true));
      dbMod.db().prepare("UPDATE rewrite_apply_attempts SET page = ?, post_id = ? WHERE id = ?")
        .run(page, postId, queued.attempt.id);
      let edits = 0;
      const handler = rewriteWorker.createRewriteApplyHandler(dependencies({
        edit: async () => { edits++; throw new Error("unexpected browser dispatch"); },
      }));
      await worker.runWorkerOnce({ owner: "ownership-test", handlers: { "rewrite.apply": handler } });
      assert.equal(edits, 0);
      assert.equal(jobs.getJob(queued.job.id)?.status, "failed");
      assert.match(jobs.getJob(queued.job.id)?.error ?? "", /configured TISTORY_BLOG_URL/);
      assert.equal(rewriteJobs.getRewriteApplyAttempt(queued.attempt.id)?.submission_token, null);
      assert.equal(dbMod.db().prepare("SELECT completed_count FROM content_refresh_history").get(), undefined);
    });
  }

  it("persists a generated suggestion and its diagnosis without live calls", async () => {
    const taskId = insertTask();
    const queued = rewriteJobs.enqueueRewriteSuggest(taskId, "known facts");
    const handler = rewriteWorker.createRewriteSuggestHandler(dependencies({
      suggest: async () => ({
        diagnosis: "low CTR", title: "new title", meta: "new meta", intro: "new intro",
        usage: { inputTokens: 10, outputTokens: 5 },
      }),
    }));
    await worker.runWorkerOnce({ owner: "test", handlers: { "rewrite.suggest": handler } });
    assert.equal(jobs.getJob(queued.job.id)?.status, "succeeded");
    const task = dbMod.db().prepare(
      "SELECT suggested_diagnosis, suggested_title, suggestion_revision FROM content_refresh_tasks WHERE id = ?"
    ).get(taskId) as { suggested_diagnosis: string; suggested_title: string; suggestion_revision: number };
    assert.deepEqual(task, { suggested_diagnosis: "low CTR", suggested_title: "new title", suggestion_revision: 1 });
  });

  it("snapshots apply input, fences before the fake click, and finalizes once", async () => {
    const taskId = insertTask(true);
    const queued = rewriteJobs.enqueueRewriteApply(taskId);
    let stateAtClick = "";
    const handler = rewriteWorker.createRewriteApplyHandler(dependencies({
      edit: async (params) => {
        assert.equal(params.newTitle, "suggested title");
        params.onSubmissionStart?.();
        stateAtClick = rewriteJobs.getRewriteApplyAttempt(queued.attempt.id)?.state ?? "";
        return { introReplaced: true, imagesBefore: 2, imagesAfter: 2, bodyLenBefore: 500, bodyLenAfter: 510 };
      },
    }));
    await worker.runWorkerOnce({ owner: "test", handlers: { "rewrite.apply": handler }, leaseMs: 10_000 });
    assert.equal(stateAtClick, "submitting");
    assert.equal(rewriteJobs.getRewriteApplyAttempt(queued.attempt.id)?.state, "applied");
    assert.equal(jobs.getJob(queued.job.id)?.status, "succeeded");
    assert.equal((dbMod.db().prepare("SELECT completed_count FROM content_refresh_history").get() as { completed_count: number }).completed_count, 1);
  });

  it("retains post-fence click failures as uncertain without recording success", async () => {
    const taskId = insertTask(true);
    const queued = rewriteJobs.enqueueRewriteApply(taskId);
    const first = rewriteWorker.createRewriteApplyHandler(dependencies({
      edit: async (params) => {
        params.onSubmissionStart?.();
        throw new Error("connection lost after click");
      },
    }));
    await worker.runWorkerOnce({ owner: "test", handlers: { "rewrite.apply": first }, leaseMs: 10_000 });
    assert.equal(rewriteJobs.getRewriteApplyAttempt(queued.attempt.id)?.state, "uncertain");
    assert.equal(rewriteJobs.getRewriteApplyAttempt(queued.attempt.id)?.applied_at, null);
    assert.equal(jobs.getJob(queued.job.id)?.status, "failed");
    assert.equal(dbMod.db().prepare("SELECT completed_count FROM content_refresh_history").get(), undefined);
    assert.throws(() => rewriteJobs.retryRewriteJob(queued.job.id), /확인/);
    rewriteJobs.enqueueRewriteSuggest(taskId, null);
    await worker.runWorkerOnce({
      owner: "regenerate-test",
      handlers: { "rewrite.suggest": rewriteWorker.createRewriteSuggestHandler(dependencies()) },
    });
    assert.deepEqual(dbMod.db().prepare("SELECT suggestion_revision FROM content_refresh_tasks WHERE id = ?").get(taskId),
      { suggestion_revision: 2 });
    assert.throws(() => rewriteJobs.enqueueRewriteApply(taskId), /수동 확인/);
    assert.equal(rewriteJobs.getRewriteApplyAttempt(queued.attempt.id)?.state, "uncertain");
  });

  it("quarantines a resumed submitting attempt without clicking or claiming success", async () => {
    const queued = rewriteJobs.enqueueRewriteApply(insertTask(true));
    dbMod.db().prepare("UPDATE rewrite_apply_attempts SET state = 'submitting', submission_token = 'old-fence' WHERE id = ?")
      .run(queued.attempt.id);
    const handler = rewriteWorker.createRewriteApplyHandler(dependencies({
      edit: async () => { throw new Error("must not click"); },
    }));
    await worker.runWorkerOnce({ owner: "test", handlers: { "rewrite.apply": handler } });
    assert.equal(rewriteJobs.getRewriteApplyAttempt(queued.attempt.id)?.state, "uncertain");
    assert.equal(jobs.getJob(queued.job.id)?.status, "failed");
    assert.equal(dbMod.db().prepare("SELECT completed_count FROM content_refresh_history").get(), undefined);
  });

  it("keeps a pre-fence parent shutdown prepared and retries the same attempt", async () => {
    const queued = rewriteJobs.enqueueRewriteApply(insertTask(true));
    const parent = new AbortController();
    const handler = rewriteWorker.createRewriteApplyHandler(dependencies({
      edit: async ({ signal }) => {
        parent.abort("SIGTERM");
        signal?.throwIfAborted();
        throw new Error("expected shutdown");
      },
    }));
    await worker.runWorkerOnce({ owner: "shutdown", signal: parent.signal, handlers: { "rewrite.apply": handler } });
    assert.equal(jobs.getJob(queued.job.id)?.status, "pending");
    assert.equal(rewriteJobs.getRewriteApplyAttempt(queued.attempt.id)?.state, "prepared");
    assert.equal(rewriteJobs.getRewriteApplyAttempt(queued.attempt.id)?.submission_token, null);
    dbMod.db().prepare("UPDATE jobs SET available_at_ms = 0 WHERE id = ?").run(queued.job.id);
    let clicks = 0;
    await worker.runWorkerOnce({ owner: "restarted", handlers: {
      "rewrite.apply": rewriteWorker.createRewriteApplyHandler(dependencies({
        edit: async (params) => {
          params.onSubmissionStart?.();
          clicks++;
          return { introReplaced: true, imagesBefore: 1, imagesAfter: 1, bodyLenBefore: 300, bodyLenAfter: 300 };
        },
      })),
    } });
    assert.equal(clicks, 1);
    assert.equal(jobs.getJob(queued.job.id)?.status, "succeeded");
    assert.equal(rewriteJobs.getRewriteApplyAttempt(queued.attempt.id)?.state, "applied");
  });

  it("distinguishes a live operator cancellation from the original claimed snapshot", async () => {
    const queued = rewriteJobs.enqueueRewriteApply(insertTask(true));
    const handler = rewriteWorker.createRewriteApplyHandler(dependencies({
      edit: async (params) => {
        jobs.requestJobCancellation(queued.job.id);
        params.onProgress?.("cancel", 10);
        throw new Error("expected cancellation");
      },
    }));
    await worker.runWorkerOnce({ owner: "cancel", handlers: { "rewrite.apply": handler } });
    assert.equal(jobs.getJob(queued.job.id)?.status, "cancelled");
    assert.equal(rewriteJobs.getRewriteApplyAttempt(queued.attempt.id)?.state, "cancelled");
  });

  it("does not let a lease-lost pre-fence handler mutate its successor's attempt", async () => {
    const queued = rewriteJobs.enqueueRewriteApply(insertTask(true));
    const handler = rewriteWorker.createRewriteApplyHandler(dependencies({
      edit: async (params) => {
        const current = jobs.getJob(queued.job.id)!;
        const nowMs = current.lease_expires_at_ms! + 1;
        jobs.recoverStaleJobs({ nowMs });
        assert.ok(jobs.claimJob({ id: current.id, owner: "successor", nowMs: nowMs + 5_000 }));
        dbMod.db().prepare("UPDATE rewrite_apply_attempts SET last_error = 'successor evidence' WHERE id = ?").run(queued.attempt.id);
        params.onProgress?.("lost", 10);
        throw new Error("old handler unwinding");
      },
    }));
    await worker.runWorkerOnce({ owner: "old", handlers: { "rewrite.apply": handler } });
    assert.equal(jobs.getJob(queued.job.id)?.lease_owner, "successor");
    assert.equal(rewriteJobs.getRewriteApplyAttempt(queued.attempt.id)?.state, "prepared");
    assert.equal(rewriteJobs.getRewriteApplyAttempt(queued.attempt.id)?.last_error, "successor evidence");
  });

  for (const outcome of ["success", "error"]) {
    it(`retains post-fence ${outcome} semantics during parent shutdown`, async () => {
      const queued = rewriteJobs.enqueueRewriteApply(insertTask(true));
      const parent = new AbortController();
      const handler = rewriteWorker.createRewriteApplyHandler(dependencies({
        edit: async (params) => {
          params.onSubmissionStart?.();
          parent.abort("SIGTERM");
          assert.equal(params.signal?.aborted, false);
          if (outcome === "error") throw new Error("remote outcome lost");
          return { introReplaced: true, imagesBefore: 1, imagesAfter: 1, bodyLenBefore: 300, bodyLenAfter: 300 };
        },
      }));
      await worker.runWorkerOnce({ owner: "shutdown", signal: parent.signal, handlers: { "rewrite.apply": handler } });
      assert.equal(rewriteJobs.getRewriteApplyAttempt(queued.attempt.id)?.state, outcome === "success" ? "applied" : "uncertain");
      assert.equal(jobs.getJob(queued.job.id)?.status, outcome === "success" ? "succeeded" : "failed");
    });
  }

  it("resumes measurements and records per-row errors", async () => {
    const first = appliedAttempt("https://example.test/1");
    const second = appliedAttempt("https://example.test/2");
    const measure = (await import("../src/lib/rewrite-measurements")).runDueRewriteMeasurements;
    const result = await measure(dbMod.db(), 20, {
      queryPageStats: async (page) => {
        if (page.endsWith("/2")) throw new Error("temporary GSC error");
        return { clicks: 3, impressions: 100, ctr: 0.03, position: 4 };
      },
    });
    assert.deepEqual(result, { checked: 2, measured: 1, failed: 1, remaining: 1 });
    assert.ok(rewriteJobs.getRewriteApplyAttempt(first)?.measured_at);
    assert.equal(rewriteJobs.getRewriteApplyAttempt(second)?.measured_at, null);
  });
});

function dependencies(overrides: Partial<import("../src/lib/rewrite-worker").RewriteWorkerDependencies> = {}) {
  return {
    fetchPost: async () => ({ title: "current", intro: "current intro" }),
    queryPage: async () => [],
    suggest: async () => ({
      diagnosis: "diagnosis", title: "title", meta: "meta", intro: "intro",
      usage: { inputTokens: 1, outputTokens: 1 },
    }),
    edit: async () => ({ introReplaced: true, imagesBefore: 1, imagesAfter: 1, bodyLenBefore: 300, bodyLenAfter: 300 }),
    measure: async () => ({ checked: 0, measured: 0, failed: 0, remaining: 0 }),
    isGscAuthorized: () => true,
    usage: () => {},
    ...overrides,
  };
}

function insertTask(withSuggestion = false): number {
  const result = dbMod.db().prepare(
    `INSERT INTO content_refresh_tasks
       (page, clicks, impressions, ctr, position, status, suggested_title, suggested_meta,
        suggested_intro, suggestion_revision)
     VALUES ('https://example.tistory.com/123', 2, 100, 0.02, 5, 'queued', ?, ?, ?, ?)`
  ).run(
    withSuggestion ? "suggested title" : null,
    withSuggestion ? "suggested meta" : null,
    withSuggestion ? "suggested intro" : null,
    withSuggestion ? 1 : 0
  );
  return Number(result.lastInsertRowid);
}

function appliedAttempt(page: string): number {
  const result = dbMod.db().prepare(
    `INSERT INTO rewrite_apply_attempts
       (page, post_id, suggestion_revision, suggested_title, state, applied_at, measure_due_at)
     VALUES (?, 1, 1, 'title', 'applied', datetime('now', '-22 days'), datetime('now', '-1 day'))`
  ).run(page);
  return Number(result.lastInsertRowid);
}
