import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-rewrite-api-"));
process.env.TISTORY_DATA_DIR = tmpDir;
process.env.TISTORY_BLOG_URL = "https://example.tistory.com";

let dbMod: typeof import("../src/lib/db");
let jobs: typeof import("../src/lib/jobs");
let rewriteJobs: typeof import("../src/lib/rewrite-jobs");
let suggestRoute: typeof import("../src/app/api/gsc/refresh-tasks/suggest/route");
let applyRoute: typeof import("../src/app/api/gsc/refresh-tasks/apply/route");
let tasksRoute: typeof import("../src/app/api/gsc/refresh-tasks/route");
let detailRoute: typeof import("../src/app/api/gsc/refresh-tasks/jobs/[jobId]/route");
let cancelRoute: typeof import("../src/app/api/gsc/refresh-tasks/jobs/[jobId]/cancel/route");
let retryRoute: typeof import("../src/app/api/gsc/refresh-tasks/jobs/[jobId]/retry/route");
let resolutionRoute: typeof import("../src/app/api/gsc/refresh-tasks/apply-attempts/[attemptId]/resolution/route");

before(async () => {
  dbMod = await import("../src/lib/db");
  jobs = await import("../src/lib/jobs");
  rewriteJobs = await import("../src/lib/rewrite-jobs");
  suggestRoute = await import("../src/app/api/gsc/refresh-tasks/suggest/route");
  applyRoute = await import("../src/app/api/gsc/refresh-tasks/apply/route");
  tasksRoute = await import("../src/app/api/gsc/refresh-tasks/route");
  detailRoute = await import("../src/app/api/gsc/refresh-tasks/jobs/[jobId]/route");
  cancelRoute = await import("../src/app/api/gsc/refresh-tasks/jobs/[jobId]/cancel/route");
  retryRoute = await import("../src/app/api/gsc/refresh-tasks/jobs/[jobId]/retry/route");
  resolutionRoute = await import("../src/app/api/gsc/refresh-tasks/apply-attempts/[attemptId]/resolution/route");
});

beforeEach(() => {
  dbMod.db().exec(`
    DELETE FROM job_resource_leases;
    DELETE FROM rewrite_apply_attempts;
    DELETE FROM jobs;
    DELETE FROM content_refresh_tasks;
    DELETE FROM content_refresh_history;
  `);
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("rewrite durable APIs", () => {
  for (const page of [
    "https://foreign.example.test/123",
    "https://example.tistory.com@foreign.example.test/123",
    "https://foreign.example.test@example.tistory.com/123",
    "https://example.tistory.com/123/extra",
    "https://example.tistory.com/9007199254740992",
  ]) {
    it(`rejects ingestion and persisted task enqueue for ${page}`, async () => {
      assert.equal((await tasksRoute.POST(jsonRequest("/", { page }))).status, 400);
      assert.deepEqual(dbMod.db().prepare("SELECT COUNT(*) n FROM content_refresh_tasks").get(), { n: 0 });
      const taskId = insertTask(true);
      dbMod.db().prepare("UPDATE content_refresh_tasks SET page = ? WHERE id = ?").run(page, taskId);
      assert.equal((await suggestRoute.POST(jsonRequest("/suggest", { id: taskId }))).status, 400);
      assert.equal((await applyRoute.POST(jsonRequest("/apply", { id: taskId }))).status, 400);
      assert.deepEqual(dbMod.db().prepare("SELECT COUNT(*) n FROM jobs").get(), { n: 0 });
      assert.deepEqual(dbMod.db().prepare("SELECT COUNT(*) n FROM rewrite_apply_attempts").get(), { n: 0 });
    });
  }

  it("ingests configured desktop and mobile article fixtures", async () => {
    for (const page of ["https://example.tistory.com/123", "https://example.tistory.com/m/456?q=1#intro"]) {
      assert.equal((await tasksRoute.POST(jsonRequest("/", { page }))).status, 200);
    }
    assert.deepEqual(dbMod.db().prepare("SELECT COUNT(*) n FROM content_refresh_tasks").get(), { n: 2 });
  });

  for (const [page, postId] of [["https://foreign.example.test/123", 123], ["https://example.tistory.com/123", 456]] as const) {
    it(`rejects stale attempt reuse, fencing and retry for ${page} with ID ${postId}`, () => {
      const taskId = insertTask(true);
      const queued = rewriteJobs.enqueueRewriteApply(taskId);
      dbMod.db().prepare("UPDATE rewrite_apply_attempts SET page = ?, post_id = ? WHERE id = ?")
        .run(page, postId, queued.attempt.id);
      assert.throws(() => rewriteJobs.enqueueRewriteApply(taskId), /configured TISTORY_BLOG_URL/);
      const claim = jobs.claimJob({ id: queued.job.id, owner: "ownership-test" });
      assert.ok(claim);
      assert.throws(() => rewriteJobs.createApplySubmissionFence(queued.attempt.id, queued.job.id, claim.lease_token), /configured TISTORY_BLOG_URL/);
      assert.equal(rewriteJobs.getRewriteApplyAttempt(queued.attempt.id)?.state, "prepared");
      assert.equal(rewriteJobs.getRewriteApplyAttempt(queued.attempt.id)?.submission_token, null);
      jobs.failJob(queued.job.id, claim.lease_token, "invalid target");
      assert.throws(() => rewriteJobs.retryRewriteJob(queued.job.id), /configured TISTORY_BLOG_URL/);
      assert.equal(jobs.getJob(queued.job.id)?.status, "failed");
    });
  }

  it("rejects retry of a persisted suggestion whose target is now foreign", () => {
    const taskId = insertTask(false);
    const queued = rewriteJobs.enqueueRewriteSuggest(taskId, null);
    dbMod.db().prepare("UPDATE jobs SET status = 'failed' WHERE id = ?").run(queued.job.id);
    dbMod.db().prepare("UPDATE content_refresh_tasks SET page = 'https://foreign.example.test/123' WHERE id = ?").run(taskId);
    assert.throws(() => rewriteJobs.retryRewriteJob(queued.job.id), /configured TISTORY_BLOG_URL/);
    assert.equal(jobs.getJob(queued.job.id)?.status, "failed");
  });

  it("enqueues and deduplicates suggestion work, then hydrates it", async () => {
    const taskId = insertTask(false);
    const first = await suggestRoute.POST(jsonRequest("/suggest", { id: taskId }));
    const firstBody = await first.json() as { jobId: number; queued: boolean };
    const duplicate = await suggestRoute.POST(jsonRequest("/suggest", { id: taskId }));
    const duplicateBody = await duplicate.json() as { jobId: number; queued: boolean };
    assert.equal(first.status, 202);
    assert.equal(duplicate.status, 200);
    assert.equal(duplicateBody.jobId, firstBody.jobId);
    const list = await tasksRoute.GET(new Request("http://localhost/api/gsc/refresh-tasks"));
    const listBody = await list.json() as { tasks: { suggestJob: { id: number; status: string } }[] };
    assert.equal(listBody.tasks[0].suggestJob.id, firstBody.jobId);
    assert.equal(listBody.tasks[0].suggestJob.status, "pending");
  });

  it("snapshots apply input and exposes detail and pending cancellation", async () => {
    const taskId = insertTask(true);
    const response = await applyRoute.POST(jsonRequest("/apply", { id: taskId }));
    const body = await response.json() as { jobId: number; attemptId: number };
    assert.equal(response.status, 202);
    const attempt = rewriteJobs.getRewriteApplyAttempt(body.attemptId);
    assert.equal(attempt?.suggested_title, "suggested title");
    assert.equal(jobs.getJob(body.jobId)?.resource_key, "tistory.write");
    const context = { params: Promise.resolve({ jobId: String(body.jobId) }) };
    assert.equal((await detailRoute.GET(new Request("http://localhost"), context)).status, 200);
    const cancelled = await cancelRoute.POST(new Request("http://localhost", { method: "POST" }), context);
    assert.equal(cancelled.status, 200);
    assert.equal(rewriteJobs.getRewriteApplyAttempt(body.attemptId)?.state, "cancelled");
  });

  it("blocks deletion during submission and uncertainty, then allows confirmed completion", async () => {
    const taskId = insertTask(true);
    const queued = rewriteJobs.enqueueRewriteApply(taskId);
    // 최종 저장 요청이 나간 순간(submitting)에는 삭제를 막는다.
    dbMod.db().prepare(
      `UPDATE rewrite_apply_attempts SET state = 'submitting', submission_token = 'token' WHERE id = ?`
    ).run(queued.attempt.id);
    dbMod.db().prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(queued.job.id);
    const blocked = await tasksRoute.DELETE(new Request(`http://localhost/api/gsc/refresh-tasks?id=${taskId}`, { method: "DELETE" }));
    assert.equal(blocked.status, 409);
    dbMod.db().prepare("UPDATE rewrite_apply_attempts SET state = 'uncertain' WHERE id = ?").run(queued.attempt.id);
    dbMod.db().prepare("UPDATE jobs SET status = 'failed' WHERE id = ?").run(queued.job.id);
    assert.equal((await tasksRoute.DELETE(new Request(`http://localhost/api/gsc/refresh-tasks?id=${taskId}`))).status, 409);
    // Only a resolved external outcome allows deletion.
    dbMod.db().prepare(
      `UPDATE rewrite_apply_attempts SET state = 'applied' WHERE id = ?`
    ).run(queued.attempt.id);
    dbMod.db().prepare("UPDATE jobs SET status = 'succeeded' WHERE id = ?").run(queued.job.id);
    const deletion = await tasksRoute.DELETE(new Request(`http://localhost/api/gsc/refresh-tasks?id=${taskId}`, { method: "DELETE" }));
    assert.equal(deletion.status, 200);
  });

  for (const state of ["submitting", "uncertain"]) {
    it(`blocks a regenerated suggestion and task deletion while any prior revision is ${state}`, async () => {
      const taskId = insertTask(true);
      const queued = rewriteJobs.enqueueRewriteApply(taskId);
      dbMod.db().prepare("UPDATE rewrite_apply_attempts SET state = ? WHERE id = ?").run(state, queued.attempt.id);
      dbMod.db().prepare("UPDATE jobs SET status = 'failed' WHERE id = ?").run(queued.job.id);
      dbMod.db().prepare("UPDATE content_refresh_tasks SET suggestion_revision = 2, suggested_title = 'regenerated', latest_apply_attempt_id = NULL WHERE id = ?").run(taskId);
      const response = await applyRoute.POST(jsonRequest("/apply", { id: taskId }));
      assert.equal(response.status, 409);
      assert.equal((await tasksRoute.DELETE(new Request(`http://localhost/api/gsc/refresh-tasks?id=${taskId}`))).status, 409);
      assert.deepEqual(dbMod.db().prepare("SELECT COUNT(*) n FROM rewrite_apply_attempts").get(), { n: 1 });
      assert.deepEqual(dbMod.db().prepare("SELECT COUNT(*) n FROM jobs").get(), { n: 1 });
    });
  }

  it("blocks new tasks and URL aliases for a detached unresolved remote post", async () => {
    const taskId = insertTask(true);
    const queued = rewriteJobs.enqueueRewriteApply(taskId);
    dbMod.db().prepare("UPDATE rewrite_apply_attempts SET state = 'uncertain', task_id = NULL WHERE id = ?").run(queued.attempt.id);
    dbMod.db().prepare("UPDATE jobs SET status = 'failed' WHERE id = ?").run(queued.job.id);
    dbMod.db().prepare("UPDATE content_refresh_tasks SET page = 'https://example.tistory.com/m/123?alias=1', latest_apply_attempt_id = NULL WHERE id = ?").run(taskId);
    assert.equal((await applyRoute.POST(jsonRequest("/apply", { id: taskId }))).status, 409);
    assert.equal((await tasksRoute.DELETE(new Request(`http://localhost/api/gsc/refresh-tasks?id=${taskId}`))).status, 409);
    dbMod.db().prepare("UPDATE content_refresh_tasks SET page = 'https://example.tistory.com/456' WHERE id = ?").run(taskId);
    assert.equal((await applyRoute.POST(jsonRequest("/apply", { id: taskId }))).status, 202, "another remote post is independent");
  });

  it("rechecks remote uncertainty at the fence and retry, including already-prepared work", () => {
    const taskId = insertTask(true);
    const first = rewriteJobs.enqueueRewriteApply(taskId);
    dbMod.db().prepare("UPDATE content_refresh_tasks SET suggestion_revision = 2 WHERE id = ?").run(taskId);
    const second = rewriteJobs.enqueueRewriteApply(taskId);
    dbMod.db().prepare("UPDATE rewrite_apply_attempts SET state = 'uncertain', task_id = NULL WHERE id = ?").run(first.attempt.id);
    dbMod.db().prepare("UPDATE jobs SET status = 'failed' WHERE id = ?").run(first.job.id);
    const claim = jobs.claimJob({ id: second.job.id, owner: "fence-test" });
    assert.ok(claim);
    assert.throws(() => rewriteJobs.createApplySubmissionFence(second.attempt.id, second.job.id, claim.lease_token), /수동 확인/);
    assert.equal(rewriteJobs.getRewriteApplyAttempt(second.attempt.id)?.state, "prepared");
    assert.equal(rewriteJobs.getRewriteApplyAttempt(second.attempt.id)?.submission_token, null);
    jobs.failJob(second.job.id, claim.lease_token, "blocked");
    assert.throws(() => rewriteJobs.retryRewriteJob(second.job.id), /수동 확인/);
    assert.deepEqual(dbMod.db().prepare("SELECT COUNT(*) n FROM jobs").get(), { n: 2 });
    rewriteJobs.resolveRewriteApplyAttempt(first.attempt.id, { outcome: "confirmed_absent", note: "isolated test confirmation" });
    assert.equal(rewriteJobs.retryRewriteJob(second.job.id).status, "pending");
  });

  it("rejects malformed IDs and apply without a suggestion", async () => {
    assert.equal((await suggestRoute.POST(jsonRequest("/suggest", { id: 0 }))).status, 400);
    const taskId = insertTask(false);
    assert.equal((await applyRoute.POST(jsonRequest("/apply", { id: taskId }))).status, 400);
    assert.equal((await detailRoute.GET(new Request("http://localhost"), {
      params: Promise.resolve({ jobId: "bad" }),
    })).status, 400);
  });

  it("isolates an absent receipt from a retried uncertain submission and preserves both receipts", async () => {
    const taskId = insertTask(true);
    const first = rewriteJobs.enqueueRewriteApply(taskId);
    const firstToken = submitUncertain(first.job.id, first.attempt.id);
    const firstContext = { params: Promise.resolve({ attemptId: String(first.attempt.id) }) };
    const absent = { outcome: "confirmed_absent", note: "First submission is absent" };
    assert.equal((await resolutionRoute.PUT(jsonRequest("/resolution", absent, "PUT"), firstContext)).status, 200);
    const firstReceipt = rewriteJobs.getRewriteApplyAttempt(first.attempt.id);
    const originalJob = jobs.getJob(first.job.id);

    const retried = rewriteJobs.retryRewriteJob(first.job.id);
    const second = rewriteJobs.getRewriteJobView(retried.id)!.applyAttempt!;
    assert.notEqual(second.id, first.attempt.id);
    assert.notEqual(retried.id, first.job.id);
    assert.equal(retried.retry_of_id, first.job.id);
    assert.deepEqual(JSON.parse(retried.payload!), { attemptId: second.id });
    assert.deepEqual(retried, jobs.getJob(retried.id));
    assert.deepEqual(dbMod.db().prepare("SELECT latest_apply_attempt_id, status FROM content_refresh_tasks WHERE id = ?").get(taskId), {
      latest_apply_attempt_id: second.id, status: "in_progress",
    });
    const secondToken = submitUncertain(retried.id, second.id);
    assert.notEqual(secondToken, firstToken);
    const uncertainReceipt = rewriteJobs.getRewriteApplyAttempt(second.id);

    const replay = await resolutionRoute.PUT(jsonRequest("/resolution", absent, "PUT"), firstContext);
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).alreadyResolved, true);
    assert.equal((await resolutionRoute.PUT(jsonRequest("/resolution", {
      outcome: "confirmed_applied", note: "Stale contradictory resolution",
    }, "PUT"), firstContext)).status, 409);
    assert.throws(() => rewriteJobs.finalizeAppliedAttempt(first.attempt.id, firstToken, {}), /저장하지 못했습니다/);
    assert.throws(() => rewriteJobs.finalizeAppliedAttempt(second.id, firstToken, {}), /저장하지 못했습니다/);
    assert.throws(() => rewriteJobs.retryRewriteJob(first.job.id), /수동 확인/);
    assert.deepEqual(rewriteJobs.getRewriteApplyAttempt(second.id), uncertainReceipt);
    assert.deepEqual(rewriteJobs.getRewriteApplyAttempt(first.attempt.id), firstReceipt);
    assert.deepEqual(jobs.getJob(first.job.id), originalJob);
    assert.deepEqual(rewriteJobs.getRewriteJobView(first.job.id)!.applyAttempt, firstReceipt);
    assert.deepEqual(dbMod.db().prepare("SELECT COUNT(*) n FROM content_refresh_history").get(), { n: 0 });

    const secondContext = { params: Promise.resolve({ attemptId: String(second.id) }) };
    assert.equal((await resolutionRoute.PUT(jsonRequest("/resolution", {
      outcome: "confirmed_applied", note: "Second submission is present",
    }, "PUT"), secondContext)).status, 200);
    const receipts = dbMod.db().prepare(
      `SELECT id, job_id, submission_token, resolution_outcome, resolution_note, resolved_by,
              submission_started_at IS NOT NULL AS submitted, resolved_at IS NOT NULL AS resolved
       FROM rewrite_apply_attempts ORDER BY id`
    ).all();
    assert.deepEqual(receipts, [
      { id: first.attempt.id, job_id: first.job.id, submission_token: firstToken,
        resolution_outcome: "confirmed_absent", resolution_note: absent.note,
        resolved_by: "local-operator", submitted: 1, resolved: 1 },
      { id: second.id, job_id: retried.id, submission_token: secondToken,
        resolution_outcome: "confirmed_applied", resolution_note: "Second submission is present",
        resolved_by: "local-operator", submitted: 1, resolved: 1 },
    ]);
  });

  for (const deleteTask of [false, true]) {
    it(`cannot retry an absent ancestor after its applied successor's completed task is ${deleteTask ? "deleted" : "retained"}`, async () => {
      const taskId = insertTask(true);
      const first = rewriteJobs.enqueueRewriteApply(taskId);
      submitUncertain(first.job.id, first.attempt.id);
      rewriteJobs.resolveRewriteApplyAttempt(first.attempt.id, {
        outcome: "confirmed_absent", note: "First submission is absent",
      });
      const firstReceipt = rewriteJobs.getRewriteApplyAttempt(first.attempt.id)!;
      const retried = rewriteJobs.retryRewriteJob(first.job.id);
      const second = rewriteJobs.getRewriteJobView(retried.id)!.applyAttempt!;
      const claim = jobs.claimJob({ id: retried.id, owner: "completed-task-retry-test" });
      assert.ok(claim);
      const token = rewriteJobs.createApplySubmissionFence(second.id, retried.id, claim.lease_token);
      const result = { fixture: "Second submission applied" };
      rewriteJobs.finalizeAppliedAttempt(second.id, token, result);
      assert.equal(jobs.completeJob(retried.id, claim.lease_token, result), true);
      const secondReceipt = rewriteJobs.getRewriteApplyAttempt(second.id)!;
      assert.equal(secondReceipt.state, "applied");
      assert.deepEqual(dbMod.db().prepare("SELECT status FROM content_refresh_tasks WHERE id = ?").get(taskId), { status: "done" });

      if (deleteTask) {
        const deletion = await tasksRoute.DELETE(new Request(`http://localhost/api/gsc/refresh-tasks?id=${taskId}`, { method: "DELETE" }));
        assert.equal(deletion.status, 200);
      }
      assert.deepEqual(rewriteJobs.getRewriteApplyAttempt(first.attempt.id), { ...firstReceipt, task_id: deleteTask ? null : taskId });
      assert.deepEqual(rewriteJobs.getRewriteApplyAttempt(second.id), { ...secondReceipt, task_id: deleteTask ? null : taskId });
      const snapshot = () => ["jobs", "rewrite_apply_attempts", "content_refresh_tasks", "content_refresh_history"]
        .map(table => dbMod.db().prepare(`SELECT * FROM ${table}`).all());
      const retained = snapshot();

      const response = await retryRoute.POST(jsonRequest("/retry", {}), {
        params: Promise.resolve({ jobId: String(first.job.id) }),
      });
      assert.equal(response.status, deleteTask ? 404 : 409);
      assert.throws(() => rewriteJobs.retryRewriteJob(first.job.id), {
        name: "Error", status: deleteTask ? 404 : 409,
        message: deleteTask ? "Source refresh task no longer exists." : "This suggestion revision has already been applied.",
      });
      assert.deepEqual(snapshot(), retained, "Rejected retries preserve both receipts, jobs and completion history");
      assert.equal(jobs.claimJob({ types: [rewriteJobs.REWRITE_APPLY_JOB_TYPE], owner: "no-revival-test" }), null);
    });
  }

  for (const state of ["prepared", "cancelled", "confirmed_absent"] as const) {
    it(`creates a fresh ${state} retry snapshot and deduplicates pending/running retries`, async () => {
      const taskId = insertTask(true);
      const first = rewriteJobs.enqueueRewriteApply(taskId);
      if (state === "confirmed_absent") {
        submitUncertain(first.job.id, first.attempt.id);
        rewriteJobs.resolveRewriteApplyAttempt(first.attempt.id, { outcome: "confirmed_absent", note: "Absent" });
      } else if (state === "cancelled") {
        rewriteJobs.cancelRewriteJob(first.job.id);
      } else {
        const claim = jobs.claimJob({ id: first.job.id, owner: "retry-test" })!;
        jobs.failJob(first.job.id, claim.lease_token, "Failed before submission");
      }
      const original = rewriteJobs.getRewriteApplyAttempt(first.attempt.id)!;
      const originalJob = jobs.getJob(first.job.id);
      dbMod.db().prepare("UPDATE content_refresh_tasks SET suggested_title = 'changed after snapshot' WHERE id = ?").run(taskId);
      const retried = rewriteJobs.retryRewriteJob(first.job.id);
      const attempt = rewriteJobs.getRewriteJobView(retried.id)!.applyAttempt!;
      assert.notEqual(attempt.id, original.id);
      assert.deepEqual(JSON.parse(retried.payload!), { attemptId: attempt.id });
      assert.equal(attempt.state, "prepared");
      assert.equal(attempt.suggested_title, original.suggested_title);
      assert.equal(attempt.baseline_ctr, original.baseline_ctr);
      assert.equal(attempt.submission_token, null);
      assert.equal(attempt.resolution_outcome, null);
      assert.equal(attempt.diagnostics_dir, null);
      const retired = rewriteJobs.getRewriteApplyAttempt(original.id)!;
      assert.deepEqual({ ...retired, state: original.state, updated_at: undefined }, { ...original, updated_at: undefined });
      assert.equal(retired.state, state === "prepared" ? "cancelled" : state);
      assert.deepEqual(jobs.getJob(first.job.id), originalJob);
      assert.deepEqual(rewriteJobs.retryRewriteJob(first.job.id), retried);
      const duplicateApply = rewriteJobs.enqueueRewriteApply(taskId);
      assert.equal(duplicateApply.inserted, false);
      assert.equal(duplicateApply.attempt.id, attempt.id);

      const claim = jobs.claimJob({ id: retried.id, owner: "retry-test" })!;
      assert.ok(claim);
      const beforeDuplicate = jobs.getJob(retried.id);
      const duplicate = await retryRoute.POST(jsonRequest("/retry", {}), {
        params: Promise.resolve({ jobId: String(first.job.id) }),
      });
      assert.equal(duplicate.status, 202);
      assert.equal((await duplicate.json()).jobId, retried.id);
      assert.deepEqual(jobs.getJob(retried.id), beforeDuplicate);
      assert.deepEqual(rewriteJobs.getRewriteApplyAttempt(attempt.id), attempt);
      assert.deepEqual(dbMod.db().prepare("SELECT COUNT(*) n FROM rewrite_apply_attempts").get(), { n: 2 });
      assert.deepEqual(dbMod.db().prepare("SELECT COUNT(*) n FROM jobs").get(), { n: 2 });
    });

    it(`uses a fresh identity when apply enqueue retries ${state} work`, () => {
      const first = rewriteJobs.enqueueRewriteApply(insertTask(true));
      dbMod.db().prepare("UPDATE rewrite_apply_attempts SET state = ? WHERE id = ?").run(state, first.attempt.id);
      dbMod.db().prepare("UPDATE jobs SET status = 'failed' WHERE id = ?").run(first.job.id);
      const retried = rewriteJobs.enqueueRewriteApply(first.attempt.task_id!);
      assert.equal(retried.inserted, true);
      assert.notEqual(retried.attempt.id, first.attempt.id);
      assert.equal(retried.job.retry_of_id, first.job.id);
      assert.equal(rewriteJobs.getRewriteApplyAttempt(first.attempt.id)?.job_id, first.job.id);
      assert.deepEqual(JSON.parse(retried.job.payload!), { attemptId: retried.attempt.id });
    });
  }

  for (const failure of [
    "BEFORE INSERT ON rewrite_apply_attempts",
    "BEFORE UPDATE OF payload ON jobs",
    "BEFORE UPDATE OF latest_apply_attempt_id ON content_refresh_tasks",
  ]) {
    it(`rolls back retry identity and lineage on ${failure}`, () => {
      const first = rewriteJobs.enqueueRewriteApply(insertTask(true));
      dbMod.db().prepare("UPDATE jobs SET status = 'failed' WHERE id = ?").run(first.job.id);
      const snapshot = () => ["jobs", "rewrite_apply_attempts", "content_refresh_tasks"]
        .map(table => dbMod.db().prepare(`SELECT * FROM ${table} ORDER BY id`).all());
      const original = snapshot();
      dbMod.db().exec(`CREATE TEMP TRIGGER fail_retry ${failure} BEGIN SELECT RAISE(ABORT, 'injected retry failure'); END`);
      try {
        assert.throws(() => rewriteJobs.retryRewriteJob(first.job.id), /injected retry failure/);
        assert.deepEqual(snapshot(), original);
      } finally {
        dbMod.db().exec("DROP TRIGGER fail_retry");
      }
      assert.equal(rewriteJobs.retryRewriteJob(first.job.id).status, "pending");
    });
  }

  it("does not mutate active work or leave a retry behind on a payload mismatch", () => {
    const first = rewriteJobs.enqueueRewriteApply(insertTask(true));
    assert.throws(() => rewriteJobs.retryRewriteJob(first.job.id), /not retryable/);
    assert.deepEqual(rewriteJobs.getRewriteApplyAttempt(first.attempt.id), first.attempt);
    dbMod.db().prepare("UPDATE jobs SET status = 'failed', payload = '{}' WHERE id = ?").run(first.job.id);
    assert.throws(() => rewriteJobs.retryRewriteJob(first.job.id), /payload does not match/);
    assert.deepEqual(rewriteJobs.getRewriteApplyAttempt(first.attempt.id), first.attempt);
    assert.deepEqual(dbMod.db().prepare("SELECT COUNT(*) n FROM jobs").get(), { n: 1 });
    assert.deepEqual(dbMod.db().prepare("SELECT COUNT(*) n FROM rewrite_apply_attempts").get(), { n: 1 });
  });
});

function submitUncertain(jobId: number, attemptId: number) {
  const claim = jobs.claimJob({ id: jobId, owner: "retry-test" });
  assert.ok(claim);
  const token = rewriteJobs.createApplySubmissionFence(attemptId, jobId, claim.lease_token);
  rewriteJobs.markApplyUncertain(attemptId, token, "Unknown remote outcome", "fixture-diagnostics");
  assert.equal(jobs.failJob(jobId, claim.lease_token, "Unknown remote outcome"), "failed");
  return token;
}

function jsonRequest(pathname: string, body: unknown, method = "POST") {
  return new Request(`http://localhost${pathname}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function insertTask(withSuggestion: boolean) {
  const result = dbMod.db().prepare(
    `INSERT INTO content_refresh_tasks
       (page, clicks, impressions, ctr, position, suggested_title, suggested_meta,
        suggested_intro, suggestion_revision)
     VALUES ('https://example.tistory.com/123', 2, 100, 0.02, 5, ?, ?, ?, ?)`
  ).run(
    withSuggestion ? "suggested title" : null,
    withSuggestion ? "suggested meta" : null,
    withSuggestion ? "suggested intro" : null,
    withSuggestion ? 1 : 0
  );
  return Number(result.lastInsertRowid);
}
