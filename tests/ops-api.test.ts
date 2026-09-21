import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-ops-api-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let jobsRoute: typeof import("../src/app/api/ops/jobs/route");
let failuresRoute: typeof import("../src/app/api/ops/publish-failures/route");
let staleRoute: typeof import("../src/app/api/ops/jobs/cancel-stale/route");
let jobsLib: typeof import("../src/lib/jobs");
let summaryRoute: typeof import("../src/app/api/ops/summary/route");
let backupVerifyRoute: typeof import("../src/app/api/ops/backups/verify/route");
let backupRestoreRoute: typeof import("../src/app/api/ops/backups/restore/route");
let backupsLib: typeof import("../src/lib/backups");
let runtimeStatus: typeof import("../src/lib/runtime-status");

before(async () => {
  dbMod = await import("../src/lib/db");
  jobsRoute = await import("../src/app/api/ops/jobs/route");
  failuresRoute = await import("../src/app/api/ops/publish-failures/route");
  staleRoute = await import("../src/app/api/ops/jobs/cancel-stale/route");
  jobsLib = await import("../src/lib/jobs");
  summaryRoute = await import("../src/app/api/ops/summary/route");
  backupVerifyRoute = await import("../src/app/api/ops/backups/verify/route");
  backupRestoreRoute = await import("../src/app/api/ops/backups/restore/route");
  backupsLib = await import("../src/lib/backups");
  runtimeStatus = await import("../src/lib/runtime-status");
});

beforeEach(() => {
  const conn = dbMod.db();
  conn.exec("DELETE FROM publish_job_items; DELETE FROM jobs; DELETE FROM publish_failures; DELETE FROM posts; DELETE FROM drafts; DELETE FROM topics;");
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("ops API routes", () => {
  it("returns filtered jobs with type and status facets", async () => {
    const conn = dbMod.db();
    conn
      .prepare("INSERT INTO jobs (type, status, payload) VALUES (?, ?, ?)")
      .run("draft", "failed", JSON.stringify({ topicId: 1 }));
    conn
      .prepare("INSERT INTO jobs (type, status, payload) VALUES (?, ?, ?)")
      .run("publish.run", "succeeded", JSON.stringify({ readyCount: 1 }));

    const res = await jobsRoute.GET(new Request("http://localhost/api/ops/jobs?status=failed"));
    assert.equal(res.status, 200);
    const body = (await res.json()) as { jobs: { type: string; status: string }[]; types: string[]; statuses: string[] };
    assert.equal(body.jobs.length, 1);
    assert.equal(body.jobs[0].type, "draft");
    assert.equal(body.jobs[0].status, "failed");
    assert.equal(body.types.includes("publish.run"), true);
    assert.equal(body.statuses.includes("succeeded"), true);
  });

  it("strictly validates job query parameters", async () => {
    for (const query of ["status=unknown", "limit=abc", "limit=1.5", "limit=0", "extra=1"]) {
      const res = await jobsRoute.GET(new Request(`http://localhost/api/ops/jobs?${query}`));
      assert.equal(res.status, 400);
    }
  });

  it("returns filtered publish failures with type counts", async () => {
    const conn = dbMod.db();
    const topic = conn
      .prepare("INSERT INTO topics (title, category, status) VALUES (?, ?, ?)")
      .run("테스트 주제", "AI", "ready");
    const draft = conn
      .prepare("INSERT INTO drafts (topic_id, title, body_md) VALUES (?, ?, ?)")
      .run(topic.lastInsertRowid, "테스트 초안", "본문");
    conn
      .prepare("INSERT INTO publish_failures (draft_id, topic_id, failure_type, error) VALUES (?, ?, ?, ?)")
      .run(draft.lastInsertRowid, topic.lastInsertRowid, "session", "세션 만료");

    const res = await failuresRoute.GET(new Request("http://localhost/api/ops/publish-failures?type=session"));
    assert.equal(res.status, 200);
    const body = (await res.json()) as { failures: { failure_type: string; title: string }[]; types: { type: string; count: number }[] };
    assert.equal(body.failures.length, 1);
    assert.equal(body.failures[0].failure_type, "session");
    assert.equal(body.failures[0].title, "테스트 초안");
    assert.equal(body.types.some((item) => item.type === "session" && item.count >= 1), true);
  });

  it("returns queue metadata and calculates durable staleness from the lease", async () => {
    const queued = jobsLib.enqueueJob("metadata", null, { maxAttempts: 3, availableAtMs: 0 });
    const claim = jobsLib.claimJob({ id: queued.job.id, owner: "ops-test", nowMs: 100, leaseMs: 10 });
    assert.ok(claim);
    dbMod.db().prepare("UPDATE jobs SET lease_expires_at_ms = ? WHERE id = ?").run(Date.now() - 1, queued.job.id);

    const res = await jobsRoute.GET(new Request("http://localhost/api/ops/jobs?type=metadata"));
    const body = (await res.json()) as { jobs: Record<string, unknown>[] };
    assert.equal(body.jobs.length, 1);
    assert.equal(body.jobs[0].queue_version, 1);
    assert.equal(body.jobs[0].attempts, 1);
    assert.equal(body.jobs[0].max_attempts, 3);
    assert.equal(body.jobs[0].lease_owner, "ops-test");
    assert.equal(body.jobs[0].stale, 1);
  });

  it("cooperatively cancels durable jobs and keeps legacy history read-only", async () => {
    const durable = jobsLib.enqueueJob("publish.verify", null, { availableAtMs: 0 });
    const claim = jobsLib.claimJob({ id: durable.job.id, owner: "ops-test", leaseMs: 60_000 });
    assert.ok(claim);
    const durableRes = await jobsRoute.PATCH(new Request("http://localhost/api/ops/jobs", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: durable.job.id, status: "cancelled", error: "operator" }),
    }));
    assert.equal(durableRes.status, 202);
    const durableRow = jobsLib.getJob(durable.job.id);
    assert.equal(durableRow?.status, "running");
    assert.notEqual(durableRow?.cancel_requested_at_ms, null);

    const legacyId = Number(dbMod.db().prepare(
      "INSERT INTO jobs (type, status, queue_version) VALUES ('legacy-cancel', 'running', 0)"
    ).run().lastInsertRowid);
    const legacyRes = await jobsRoute.PATCH(new Request("http://localhost/api/ops/jobs", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: legacyId, status: "failed", error: "operator" }),
    }));
    assert.equal(legacyRes.status, 409);
    assert.equal(jobsLib.getJob(legacyId)?.status, "running");

    const retryRes = await jobsRoute.POST(new Request("http://localhost/api/ops/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: legacyId, action: "retry" }),
    }));
    assert.equal(retryRes.status, 409);

    const listed = await jobsRoute.GET(new Request("http://localhost/api/ops/jobs?type=legacy-cancel"));
    const listedBody = await listed.json() as { jobs: { id: number; stale: number }[] };
    assert.equal(listedBody.jobs.length, 1);
    assert.equal(listedBody.jobs[0].id, legacyId);
    assert.equal(listedBody.jobs[0].stale, 0);
  });

  it("creates a durable retry through the jobs API", async () => {
    const source = jobsLib.enqueueJob("publish.verify", null, { availableAtMs: 0 });
    const claim = jobsLib.claimJob({ id: source.job.id, owner: "ops-test" });
    assert.ok(claim);
    jobsLib.failJob(claim.id, claim.lease_token, "failed", { retryable: false });

    const res = await jobsRoute.POST(new Request("http://localhost/api/ops/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: source.job.id, action: "retry" }),
    }));
    assert.equal(res.status, 202);
    const body = (await res.json()) as { jobId: number; retryOfId: number };
    assert.equal(body.retryOfId, source.job.id);
    assert.equal(jobsLib.getJob(body.jobId)?.retry_of_id, source.job.id);
  });

  it("rejects cloning publish batches through generic durable retry", async () => {
    const source = jobsLib.enqueueJob("publish.run", null, { availableAtMs: 0 });
    const claim = jobsLib.claimJob({ id: source.job.id, owner: "ops-test" });
    assert.ok(claim);
    jobsLib.failJob(claim.id, claim.lease_token, "failed", { retryable: false });
    const res = await jobsRoute.POST(new Request("http://localhost/api/ops/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: source.job.id, action: "retry" }),
    }));
    assert.equal(res.status, 409);
  });

  it("rejects generic controls that cannot repair feature-owned state", async () => {
    for (const type of ["publish.run", "rewrite.apply", "rewrite.suggest", "draft.generate", "thumbnail.generate", "unknown"]) {
      const source = jobsLib.enqueueJob(type, null, { availableAtMs: 0 }).job;
      const cancel = await jobsRoute.PATCH(new Request("http://localhost/api/ops/jobs", {
        method: "PATCH", body: JSON.stringify({ id: source.id, status: "cancelled" }),
      }));
      assert.equal(cancel.status, 409, type);
      assert.equal(jobsLib.getJob(source.id)?.status, "pending");
      dbMod.db().prepare("UPDATE jobs SET status = 'failed' WHERE id = ?").run(source.id);
      const retry = await jobsRoute.POST(new Request("http://localhost/api/ops/jobs", {
        method: "POST", body: JSON.stringify({ id: source.id, action: "retry" }),
      }));
      assert.equal(retry.status, 409, type);
      assert.equal(jobsLib.getJob(source.id)?.status, "failed");
    }
  });

  it("lists unresolved publish items separately from routine scheduled checks", async () => {
    const conn = dbMod.db();
    const topic = conn.prepare("INSERT INTO topics (title, category, status) VALUES ('topic', 'AI', 'scheduled')").run();
    const draft = conn.prepare("INSERT INTO drafts (topic_id, title) VALUES (?, 'draft')").run(topic.lastInsertRowid);
    const job = conn.prepare("INSERT INTO jobs (type, status, queue_version) VALUES ('publish.run', 'failed', 1)").run();
    const post = conn.prepare("INSERT INTO posts (draft_id, scheduled_at, published_at) VALUES (?, datetime('now', '-1 hour'), NULL)").run(draft.lastInsertRowid);
    conn.prepare(
      `INSERT INTO publish_job_items
       (job_id, position, draft_id, topic_id, title, category, scheduled_at, payload, status, post_id)
       SELECT ?, 0, ?, ?, 'draft', 'AI', scheduled_at, '{}', 'uncertain', ? FROM posts WHERE id = ?`
    ).run(job.lastInsertRowid, draft.lastInsertRowid, topic.lastInsertRowid, post.lastInsertRowid, post.lastInsertRowid);
    const body = await summaryRoute.GET().then((response) => response.json()) as {
      unresolvedPublishItems: unknown[];
      pendingPublishChecks: unknown[];
      upcomingScheduled: unknown[];
    };
    assert.equal(body.unresolvedPublishItems.length, 1);
    assert.equal(body.pendingPublishChecks.length, 0);
    assert.equal(body.upcomingScheduled.length, 0);
  });

  it("rejects malformed, coerced, and unknown job mutation input", async () => {
    const malformed = await jobsRoute.PATCH(new Request("http://localhost/api/ops/jobs", {
      method: "PATCH",
      body: "{",
    }));
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json() as { error: string }).error, "invalid_json");

    const coerced = await jobsRoute.POST(new Request("http://localhost/api/ops/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "1", action: "retry" }),
    }));
    assert.equal(coerced.status, 400);
    assert.equal((await coerced.json() as { error: string }).error, "invalid_job_id");

    const unknown = await jobsRoute.POST(new Request("http://localhost/api/ops/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: 1, action: "retry", extra: true }),
    }));
    assert.equal(unknown.status, 400);
    assert.equal((await unknown.json() as { error: string }).error, "unknown_field");
  });

  it("leaves legacy history untouched while recovering expired durable leases", async () => {
    const conn = dbMod.db();
    const legacy = Number(conn.prepare(
      "INSERT INTO jobs (type, status, queue_version) VALUES ('legacy-stale', 'pending', 0)"
    ).run().lastInsertRowid);
    conn.prepare("UPDATE jobs SET updated_at = datetime('now', '-2 hours') WHERE id = ?").run(legacy);
    const durable = jobsLib.enqueueJob("durable-stale", null, { maxAttempts: 2, availableAtMs: 0 });
    const claim = jobsLib.claimJob({ id: durable.job.id, owner: "ops-test", leaseMs: 60_000 });
    assert.ok(claim);
    conn.prepare("UPDATE jobs SET lease_expires_at_ms = ? WHERE id = ?").run(Date.now() - 1, durable.job.id);

    const res = await staleRoute.POST();
    const body = (await res.json()) as { requeued: number; failed: number };
    assert.equal(body.requeued, 1);
    assert.equal(body.failed, 0);
    assert.equal(jobsLib.getJob(legacy)?.status, "pending");
    assert.equal(jobsLib.getJob(durable.job.id)?.status, "pending");
  });

  it("verifies backups through a non-destructive API", async () => {
    const backup = await backupsLib.createDbBackup();
    const before = fs.readFileSync(backup.path);
    const res = await backupVerifyRoute.POST(new Request("http://localhost/api/ops/backups/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: backup.name }),
    }));
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { verification: { integrity: string } }).verification.integrity, "ok");
    assert.deepEqual(fs.readFileSync(backup.path), before);
  });

  it("strictly validates backup verification input", async () => {
    const malformed = await backupVerifyRoute.POST(new Request("http://localhost/api/ops/backups/verify", {
      method: "POST",
      body: "{",
    }));
    assert.equal(malformed.status, 400);
    const unknown = await backupVerifyRoute.POST(new Request("http://localhost/api/ops/backups/verify", {
      method: "POST",
      body: JSON.stringify({ name: "x", extra: true }),
    }));
    assert.equal(unknown.status, 400);
  });

  it("guards destructive restore while the worker is live or durable jobs are active", async () => {
    const backup = await backupsLib.createDbBackup();
    const request = () => new Request("http://localhost/api/ops/backups/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: backup.name }),
    });
    const stop = runtimeStatus.startWorkerHeartbeat("ops-test");
    const live = await backupRestoreRoute.POST(request());
    assert.equal(live.status, 409);
    assert.equal(((await live.json()) as { error: string }).error, "worker_running");
    stop();

    jobsLib.enqueueJob("restore-blocker", null);
    const active = await backupRestoreRoute.POST(request());
    assert.equal(active.status, 409);
    assert.equal(((await active.json()) as { error: string }).error, "active_jobs");
  });

  it("includes worker, backup, and storage status in the Ops summary", async () => {
    const body = await summaryRoute.GET().then((response) => response.json()) as {
      operations: { worker: { status: string }; backup: { directory: string }; storage: { breakdown: { databaseBytes: number } } };
    };
    assert.ok(["stopped", "unknown"].includes(body.operations.worker.status));
    assert.equal(body.operations.backup.directory, path.join(tmpDir, "backups"));
    assert.ok(body.operations.storage.breakdown.databaseBytes > 0);
  });

  it("returns a restore conflict for newer remote effects while backup verification still succeeds", async () => {
    const conn = dbMod.db();
    const topic = conn.prepare("INSERT INTO topics (title, category) VALUES ('snapshot', 'AI')").run().lastInsertRowid;
    conn.prepare("INSERT INTO drafts (topic_id, title) VALUES (?, 'snapshot')").run(topic);
    const backup = await backupsLib.createDbBackup();
    conn.exec("UPDATE drafts SET tistory_draft_sequence = 170");
    const before = conn.serialize();
    const request = (action: string) => new Request(`http://localhost/api/ops/backups/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: backup.name }),
    });

    assert.equal((await backupVerifyRoute.POST(request("verify"))).status, 200);
    const res = await backupRestoreRoute.POST(request("restore"));
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.error, "restore_effect_conflict");
    assert.match(body.message, /현재 DB/);
    assert.deepEqual(conn.serialize(), before);
  });
});
