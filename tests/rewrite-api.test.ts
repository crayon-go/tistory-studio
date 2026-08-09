import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-rewrite-api-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let jobs: typeof import("../src/lib/jobs");
let rewriteJobs: typeof import("../src/lib/rewrite-jobs");
let suggestRoute: typeof import("../src/app/api/gsc/refresh-tasks/suggest/route");
let applyRoute: typeof import("../src/app/api/gsc/refresh-tasks/apply/route");
let tasksRoute: typeof import("../src/app/api/gsc/refresh-tasks/route");
let detailRoute: typeof import("../src/app/api/gsc/refresh-tasks/jobs/[jobId]/route");
let cancelRoute: typeof import("../src/app/api/gsc/refresh-tasks/jobs/[jobId]/cancel/route");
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

  it("blocks deletion only while a submission is in flight, not after it settles", async () => {
    const taskId = insertTask(true);
    const queued = rewriteJobs.enqueueRewriteApply(taskId);
    // 최종 저장 요청이 나간 순간(submitting)에는 삭제를 막는다.
    dbMod.db().prepare(
      `UPDATE rewrite_apply_attempts SET state = 'submitting', submission_token = 'token' WHERE id = ?`
    ).run(queued.attempt.id);
    dbMod.db().prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(queued.job.id);
    const blocked = await tasksRoute.DELETE(new Request(`http://localhost/api/gsc/refresh-tasks?id=${taskId}`, { method: "DELETE" }));
    assert.equal(blocked.status, 409);
    // 결과 확인 절차 없이 완료(applied)로 확정되면 삭제할 수 있다.
    dbMod.db().prepare(
      `UPDATE rewrite_apply_attempts SET state = 'applied' WHERE id = ?`
    ).run(queued.attempt.id);
    dbMod.db().prepare("UPDATE jobs SET status = 'succeeded' WHERE id = ?").run(queued.job.id);
    const deletion = await tasksRoute.DELETE(new Request(`http://localhost/api/gsc/refresh-tasks?id=${taskId}`, { method: "DELETE" }));
    assert.equal(deletion.status, 200);
  });

  it("rejects malformed IDs and apply without a suggestion", async () => {
    assert.equal((await suggestRoute.POST(jsonRequest("/suggest", { id: 0 }))).status, 400);
    const taskId = insertTask(false);
    assert.equal((await applyRoute.POST(jsonRequest("/apply", { id: taskId }))).status, 400);
    assert.equal((await detailRoute.GET(new Request("http://localhost"), {
      params: Promise.resolve({ jobId: "bad" }),
    })).status, 400);
  });
});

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
