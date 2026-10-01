import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-jobs-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let jobs: typeof import("../src/lib/jobs");
let worker: typeof import("../src/lib/job-worker");

before(async () => {
  dbMod = await import("../src/lib/db");
  jobs = await import("../src/lib/jobs");
  worker = await import("../src/lib/job-worker");
});

beforeEach(() => {
  dbMod.db().prepare("DELETE FROM rewrite_apply_attempts").run();
  dbMod.db().prepare("DELETE FROM jobs").run();
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("durable job queue", () => {
  it("deduplicates active jobs but permits the key after terminal completion", () => {
    const first = jobs.enqueueJob("example", { value: 1 }, { idempotencyKey: "same", availableAtMs: 0 });
    const duplicate = jobs.enqueueJob("example", { value: 2 }, { idempotencyKey: "same", availableAtMs: 0 });
    assert.equal(first.inserted, true);
    assert.equal(duplicate.inserted, false);
    assert.equal(duplicate.job.id, first.job.id);

    const claim = jobs.claimJob({ id: first.job.id, owner: "worker-a", nowMs: 100, leaseMs: 100 });
    assert.ok(claim);
    assert.equal(jobs.completeJob(claim.id, claim.lease_token, { ok: true }), true);
    const next = jobs.enqueueJob("example", null, { idempotencyKey: "same" });
    assert.equal(next.inserted, true);
    assert.notEqual(next.job.id, first.job.id);
  });

  it("claims eligible work in FIFO order and skips future and legacy jobs", () => {
    const conn = dbMod.db();
    const legacy = Number(conn.prepare("INSERT INTO jobs (type, queue_version) VALUES ('legacy', 0)").run().lastInsertRowid);
    const later = jobs.enqueueJob("example", null, { availableAtMs: 200 });
    const first = jobs.enqueueJob("example", null, { availableAtMs: 100 });

    const claim = jobs.claimJob({ owner: "worker", nowMs: 150, leaseMs: 50 });
    assert.equal(claim?.id, first.job.id);
    assert.equal(claim?.attempts, 1);
    assert.equal(claim?.lease_expires_at_ms, 200);
    assert.equal(jobs.claimJob({ owner: "worker", nowMs: 150, leaseMs: 50 }), null);
    assert.equal((conn.prepare("SELECT queue_version FROM jobs WHERE id = ?").get(legacy) as { queue_version: number }).queue_version, 0);
    assert.equal(jobs.getJob(later.job.id)?.status, "pending");
  });

  it("lets dedicated slots partition work by included and excluded types", () => {
    const draft = jobs.enqueueJob("draft", null, { availableAtMs: 0 });
    const publish = jobs.enqueueJob("publish.run", null, { availableAtMs: 0 });

    const general = jobs.claimJob({ owner: "worker", excludeTypes: ["draft"], nowMs: 100, leaseMs: 50 });
    assert.equal(general?.id, publish.job.id);
    assert.equal(jobs.claimJob({ owner: "worker", excludeTypes: ["draft"], nowMs: 100, leaseMs: 50 }), null);
    const slot = jobs.claimJob({ owner: "worker", types: ["draft"], nowMs: 100, leaseMs: 50 });
    assert.equal(slot?.id, draft.job.id);
  });

  it("heartbeats and progress renew only the current fenced lease", () => {
    const queued = jobs.enqueueJob("example", null, { availableAtMs: 0 });
    const claim = jobs.claimJob({ id: queued.job.id, owner: "worker", nowMs: 100, leaseMs: 50 });
    assert.ok(claim);

    assert.deepEqual(jobs.heartbeatJob(claim.id, "wrong", { nowMs: 110, leaseMs: 50 }), {
      ok: false,
      cancelRequested: false,
    });
    assert.deepEqual(
      jobs.updateJobProgress(claim.id, claim.lease_token, { current: 1, total: 2 }, { nowMs: 120, leaseMs: 80 }),
      { ok: true, cancelRequested: false }
    );
    const current = jobs.getJob(claim.id);
    assert.equal(current?.lease_expires_at_ms, 200);
    assert.deepEqual(JSON.parse(current?.progress ?? "null"), { current: 1, total: 2 });
  });

  it("fences an old worker after stale recovery and a new claim", () => {
    const queued = jobs.enqueueJob("example", null, { maxAttempts: 2, availableAtMs: 0 });
    const oldClaim = jobs.claimJob({ id: queued.job.id, owner: "old", nowMs: 100, leaseMs: 10 });
    assert.ok(oldClaim);
    assert.deepEqual(jobs.recoverStaleJobs({ nowMs: 200 }), { requeued: 1, failed: 0, cancelled: 0 });

    const newClaim = jobs.claimJob({ id: queued.job.id, owner: "new", nowMs: 5_200, leaseMs: 100 });
    assert.ok(newClaim);
    assert.notEqual(newClaim.lease_token, oldClaim.lease_token);
    assert.equal(jobs.completeJob(oldClaim.id, oldClaim.lease_token, { stale: true }), false);
    assert.equal(jobs.heartbeatJob(oldClaim.id, oldClaim.lease_token).ok, false);
    assert.equal(jobs.completeJob(newClaim.id, newClaim.lease_token, { fresh: true }), true);
  });

  it("fails exhausted leases and cancels expired cancellation requests", () => {
    const exhausted = jobs.enqueueJob("once", null, { maxAttempts: 1, availableAtMs: 0 });
    const exhaustedClaim = jobs.claimJob({ id: exhausted.job.id, owner: "worker", nowMs: 10, leaseMs: 10 });
    assert.ok(exhaustedClaim);
    assert.deepEqual(jobs.recoverStaleJobs({ nowMs: 21, ids: [exhausted.job.id] }), {
      requeued: 0,
      failed: 1,
      cancelled: 0,
    });
    assert.equal(jobs.getJob(exhausted.job.id)?.status, "failed");

    const cancelling = jobs.enqueueJob("cancel", null, { maxAttempts: 2, availableAtMs: 0 });
    const cancellingClaim = jobs.claimJob({ id: cancelling.job.id, owner: "worker", nowMs: 30, leaseMs: 10 });
    assert.ok(cancellingClaim);
    assert.equal(jobs.requestJobCancellation(cancelling.job.id, "stop", 31), "requested");
    assert.equal(jobs.heartbeatJob(cancelling.job.id, cancellingClaim.lease_token, { nowMs: 32, leaseMs: 10 }).cancelRequested, true);
    assert.deepEqual(jobs.recoverStaleJobs({ nowMs: 40_000, ids: [cancelling.job.id] }), {
      requeued: 0,
      failed: 0,
      cancelled: 1,
    });
  });

  it("cancels pending jobs immediately and lets workers acknowledge running cancellation", () => {
    const pending = jobs.enqueueJob("pending");
    assert.equal(jobs.requestJobCancellation(pending.job.id, "operator", 100), "cancelled");
    assert.equal(jobs.getJob(pending.job.id)?.status, "cancelled");

    const running = jobs.enqueueJob("running", null, { availableAtMs: 0 });
    const claim = jobs.claimJob({ id: running.job.id, owner: "worker", nowMs: 100, leaseMs: 100 });
    assert.ok(claim);
    assert.equal(jobs.requestJobCancellation(running.job.id, "operator", 101), "requested");
    assert.equal(jobs.completeJob(running.job.id, claim.lease_token, { tooLate: true }), false);
    assert.equal(jobs.failJob(running.job.id, claim.lease_token, "aborted", { retryable: true, nowMs: 102 }), "cancelled");
    assert.equal(jobs.getJob(running.job.id)?.status, "cancelled");
  });

  for (const cancelled of [false, true]) {
    it(`reconciles a terminal ${cancelled ? "cancelled" : "exhausted"} rewrite lease without rerunning its handler`, () => {
      const queued = jobs.enqueueJob("rewrite.apply", null, {
        maxAttempts: cancelled ? 3 : 1, availableAtMs: 0, resourceKey: "tistory.write",
      }).job;
      const claim = jobs.claimJob({ id: queued.id, owner: "dead-worker", nowMs: 10, leaseMs: 10 });
      assert.ok(claim);
      const attemptId = Number(dbMod.db().prepare(`INSERT INTO rewrite_apply_attempts
        (job_id, page, post_id, suggestion_revision, suggested_title, state, submission_token, diagnostics_dir)
        VALUES (?, 'https://example.test/123', 123, 1, 'title', 'submitting', 'fence', 'evidence')`)
        .run(queued.id).lastInsertRowid);
      if (cancelled) jobs.requestJobCancellation(queued.id, "cancel", 11);
      const expected = { requeued: 0, failed: cancelled ? 0 : 1, cancelled: cancelled ? 1 : 0 };
      assert.deepEqual(jobs.recoverStaleJobs({ nowMs: 21 }), expected);
      assert.equal(jobs.getJob(queued.id)?.status, cancelled ? "cancelled" : "failed");
      const attempt = dbMod.db().prepare("SELECT state, last_error, submission_token, diagnostics_dir, applied_at FROM rewrite_apply_attempts WHERE id = ?").get(attemptId) as Record<string, unknown>;
      assert.equal(attempt.state, "uncertain");
      assert.match(String(attempt.last_error), /Worker lease expired/);
      assert.equal(attempt.submission_token, "fence");
      assert.equal(attempt.diagnostics_dir, "evidence");
      assert.equal(attempt.applied_at, null);
      assert.deepEqual(dbMod.db().prepare("SELECT COUNT(*) n FROM job_resource_leases").get(), { n: 0 });
      assert.deepEqual(jobs.recoverStaleJobs({ nowMs: 22 }), { requeued: 0, failed: 0, cancelled: 0 });
    });
  }

  it("rolls back terminal recovery when rewrite reconciliation cannot be persisted", () => {
    const queued = jobs.enqueueJob("rewrite.apply", null, { availableAtMs: 0, resourceKey: "tistory.write" }).job;
    const claim = jobs.claimJob({ id: queued.id, owner: "dead-worker", nowMs: 10, leaseMs: 10 });
    assert.ok(claim);
    dbMod.db().prepare(`INSERT INTO rewrite_apply_attempts
      (job_id, page, post_id, suggestion_revision, suggested_title, state)
      VALUES (?, 'https://example.test/123', 123, 1, 'title', 'submitting')`).run(queued.id);
    dbMod.db().exec("CREATE TEMP TRIGGER reject_reconcile BEFORE UPDATE ON rewrite_apply_attempts BEGIN SELECT RAISE(ABORT, 'reconcile failure'); END;");
    try {
      assert.throws(() => jobs.recoverStaleJobs({ nowMs: 21 }), /reconcile failure/);
      assert.equal(jobs.getJob(queued.id)?.status, "running");
      assert.equal(jobs.getJob(queued.id)?.lease_token, claim.lease_token);
      assert.deepEqual(dbMod.db().prepare("SELECT COUNT(*) n FROM job_resource_leases").get(), { n: 1 });
      assert.deepEqual(dbMod.db().prepare("SELECT state FROM rewrite_apply_attempts").get(), { state: "submitting" });
    } finally { dbMod.db().exec("DROP TRIGGER reject_reconcile"); }
  });

  it("retains uncertainty when a requeued submitting rewrite is cancelled before reclaim", () => {
    const queued = jobs.enqueueJob("rewrite.apply", null, { availableAtMs: 0, maxAttempts: 2 }).job;
    assert.ok(jobs.claimJob({ id: queued.id, owner: "dead-worker", nowMs: 10, leaseMs: 10 }));
    dbMod.db().prepare(`INSERT INTO rewrite_apply_attempts
      (job_id, page, post_id, suggestion_revision, suggested_title, state)
      VALUES (?, 'https://example.test/123', 123, 1, 'title', 'submitting')`).run(queued.id);
    assert.deepEqual(jobs.recoverStaleJobs({ nowMs: 21 }), { requeued: 1, failed: 0, cancelled: 0 });
    assert.equal(jobs.requestJobCancellation(queued.id), "cancelled");
    assert.deepEqual(dbMod.db().prepare("SELECT state FROM rewrite_apply_attempts").get(), { state: "uncertain" });
  });

  it("requeues retryable failures and terminates non-retryable failures", () => {
    const retryable = jobs.enqueueJob("retryable", null, { maxAttempts: 2, availableAtMs: 0 });
    const claim = jobs.claimJob({ id: retryable.job.id, owner: "worker", nowMs: 100, leaseMs: 100 });
    assert.ok(claim);
    assert.equal(jobs.failJob(claim.id, claim.lease_token, "temporary", { retryable: true, retryAtMs: 101, nowMs: 100 }), "pending");
    assert.equal(jobs.getJob(claim.id)?.available_at_ms, 101);

    const finalClaim = jobs.claimJob({ id: claim.id, owner: "worker", nowMs: 101, leaseMs: 100 });
    assert.ok(finalClaim);
    assert.equal(jobs.failJob(finalClaim.id, finalClaim.lease_token, "permanent", { retryable: false, nowMs: 102 }), "failed");
    assert.equal(jobs.getJob(finalClaim.id)?.status, "failed");
  });

  it("creates retry lineage without mutating terminal history", () => {
    const source = jobs.enqueueJob("example", { input: true }, { idempotencyKey: "lineage", maxAttempts: 3, availableAtMs: 0 });
    const claim = jobs.claimJob({ id: source.job.id, owner: "worker", nowMs: 1, leaseMs: 10 });
    assert.ok(claim);
    jobs.failJob(claim.id, claim.lease_token, "failed", { retryable: false, nowMs: 2 });

    const retried = jobs.retryJob(source.job.id, { nowMs: 3 });
    assert.notEqual(retried.id, source.job.id);
    assert.equal(retried.retry_of_id, source.job.id);
    assert.equal(retried.payload, source.job.payload);
    assert.equal(retried.max_attempts, 3);
    assert.equal(jobs.getJob(source.job.id)?.status, "failed");
    assert.equal(jobs.retryJob(source.job.id, { nowMs: 4 }).id, retried.id);
  });

  it("keeps legacy history worker-invisible and read-only", () => {
    const conn = dbMod.db();
    const id = Number(conn.prepare(
      "INSERT INTO jobs (type, status, payload, queue_version) VALUES ('route-owned', 'failed', ?, 0)"
    ).run(JSON.stringify({ value: 1 })).lastInsertRowid);
    assert.equal(jobs.claimJob({ id, owner: "worker" }), null);
    assert.throws(() => jobs.retryJob(id), /read-only history/);
    const row = jobs.getJob(id);
    assert.equal(row?.queue_version, 0);
    assert.equal(row?.status, "failed");
    assert.deepEqual(JSON.parse(row?.payload ?? "null"), { value: 1 });
  });

  it("serializes jobs sharing a resource while allowing unrelated work", () => {
    const first = jobs.enqueueJob("publish.run", null, {
      availableAtMs: 0,
      resourceKey: "tistory.write",
    });
    const second = jobs.enqueueJob("rewrite.apply", null, {
      availableAtMs: 0,
      resourceKey: "tistory.write",
    });
    const unrelated = jobs.enqueueJob("rewrite.suggest", null, { availableAtMs: 0 });
    const claimed = jobs.claimJob({ id: first.job.id, owner: "writer-a", nowMs: 10, leaseMs: 100 });
    assert.ok(claimed);
    assert.equal(jobs.claimJob({ id: second.job.id, owner: "writer-b", nowMs: 11, leaseMs: 100 }), null);
    assert.equal(jobs.claimJob({ id: unrelated.job.id, owner: "worker-b", nowMs: 11, leaseMs: 100 })?.id, unrelated.job.id);
    assert.equal(jobs.completeJob(claimed.id, claimed.lease_token), true);
    assert.equal(jobs.claimJob({ id: second.job.id, owner: "writer-b", nowMs: 12, leaseMs: 100 })?.id, second.job.id);
  });

  it("fences resource heartbeat and releases the resource during stale recovery", () => {
    const queued = jobs.enqueueJob("rewrite.apply", null, {
      availableAtMs: 0,
      maxAttempts: 2,
      resourceKey: "tistory.write",
    });
    const claim = jobs.claimJob({ id: queued.job.id, owner: "writer", nowMs: 10, leaseMs: 20 });
    assert.ok(claim);
    assert.equal(jobs.heartbeatJob(claim.id, "wrong", { nowMs: 15, leaseMs: 20 }).ok, false);
    assert.equal(jobs.heartbeatJob(claim.id, claim.lease_token, { nowMs: 15, leaseMs: 30 }).ok, true);
    const lease = dbMod.db().prepare("SELECT lease_expires_at_ms FROM job_resource_leases").get() as {
      lease_expires_at_ms: number;
    };
    assert.equal(lease.lease_expires_at_ms, 45);
    assert.deepEqual(jobs.recoverStaleJobs({ nowMs: 46 }), { requeued: 1, failed: 0, cancelled: 0 });
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) AS count FROM job_resource_leases").get() as { count: number }).count, 0);
  });
});

describe("generic worker", () => {
  it("runs a registered handler with progress and completes the job", async () => {
    const queued = jobs.enqueueJob("handled", { value: 4 });
    const worked = await worker.runWorkerOnce({
      owner: "test-worker",
      handlers: {
        handled: async ({ payload, progress }) => {
          assert.deepEqual(payload, { value: 4 });
          assert.equal(progress({ percent: 50, message: "half" }), true);
          return { answer: 8 };
        },
      },
      leaseMs: 10_000,
    });
    assert.equal(worked, true);
    const row = jobs.getJob(queued.job.id);
    assert.equal(row?.status, "succeeded");
    assert.deepEqual(JSON.parse(row?.result ?? "null"), { answer: 8 });
  });

  it("safely fails unsupported jobs without retrying", async () => {
    const queued = jobs.enqueueJob("unknown", null, { maxAttempts: 3 });
    let failedJob: import("../src/lib/jobs").ClaimedJob | undefined;
    assert.equal(await worker.runWorkerOnce({
      owner: "test-worker",
      handlers: {},
      onError(_error, job) {
        failedJob = job;
      },
    }), true);
    const row = jobs.getJob(queued.job.id);
    assert.equal(row?.status, "failed");
    assert.match(row?.error ?? "", /No worker handler/);
    assert.equal(row?.attempts, 1);
    assert.equal(failedJob?.id, queued.job.id);
    assert.equal(failedJob?.type, "unknown");
  });

  it("requeues parent shutdown without recording an operator cancellation", async () => {
    const queued = jobs.enqueueJob("handled", null, { maxAttempts: 2 });
    const parent = new AbortController();
    await worker.runWorkerOnce({
      owner: "shutdown-test", signal: parent.signal,
      handlers: { handled: async ({ signal }) => {
        parent.abort("SIGTERM");
        signal.throwIfAborted();
      } },
    });
    const row = jobs.getJob(queued.job.id)!;
    assert.equal(row.status, "pending");
    assert.equal(row.cancel_requested_at_ms, null);
    assert.equal(row.attempts, 1);
    assert.equal(row.lease_token, null);
  });
});
