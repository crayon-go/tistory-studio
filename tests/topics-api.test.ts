import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { CATEGORY_OPTIONS } from "../src/lib/categories";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-topics-api-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let topicsRoute: typeof import("../src/app/api/topics/route");
let topicRoute: typeof import("../src/app/api/topics/[id]/route");
let suggestRoute: typeof import("../src/app/api/topics/suggest/route");
let suggestJobRoute: typeof import("../src/app/api/topics/suggest/[jobId]/route");
let jobs: typeof import("../src/lib/jobs");

before(async () => {
  dbMod = await import("../src/lib/db");
  topicsRoute = await import("../src/app/api/topics/route");
  topicRoute = await import("../src/app/api/topics/[id]/route");
  suggestRoute = await import("../src/app/api/topics/suggest/route");
  suggestJobRoute = await import("../src/app/api/topics/suggest/[jobId]/route");
  jobs = await import("../src/lib/jobs");
});

beforeEach(() =>
  dbMod.db().exec("DELETE FROM publish_job_items; DELETE FROM jobs; DELETE FROM topics;")
);

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("topics API validation", () => {
  it("creates a valid topic with defaults", async () => {
    const response = await topicsRoute.POST(request("/api/topics", { title: "새 주제" }));
    assert.equal(response.status, 200);
    const body = await response.json() as { id: number };
    const row = dbMod.db().prepare("SELECT title, category, difficulty FROM topics WHERE id = ?").get(body.id);
    assert.deepEqual(row, { title: "새 주제", category: CATEGORY_OPTIONS[0], difficulty: 1 });
  });

  it("rejects malformed JSON, coercion, and unknown create fields", async () => {
    const malformed = await topicsRoute.POST(rawRequest("/api/topics", "{"));
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json() as { error: string }).error, "invalid_json");

    const coerced = await topicsRoute.POST(request("/api/topics", { title: "새 주제", difficulty: "1" }));
    assert.equal(coerced.status, 400);
    assert.equal((await coerced.json() as { error: string }).error, "invalid_field");

    const unknown = await topicsRoute.POST(request("/api/topics", { title: "새 주제", extra: true }));
    assert.equal(unknown.status, 400);
    assert.equal((await unknown.json() as { error: string }).error, "unknown_field");
  });

  it("validates patch paths, fields, and missing rows", async () => {
    const invalidPath = await topicRoute.PATCH(request("/api/topics/nope", { title: "변경" }), {
      params: Promise.resolve({ id: "nope" }),
    });
    assert.equal(invalidPath.status, 400);
    assert.equal((await invalidPath.json() as { error: string }).error, "invalid_topic_id");

    const unknown = await topicRoute.PATCH(request("/api/topics/1", { extra: true }), {
      params: Promise.resolve({ id: "1" }),
    });
    assert.equal(unknown.status, 400);
    assert.equal((await unknown.json() as { error: string }).error, "unknown_field");

    const missing = await topicRoute.PATCH(request("/api/topics/999", { title: "변경" }), {
      params: Promise.resolve({ id: "999" }),
    });
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), {
      error: "topic_not_found",
      message: "주제를 찾을 수 없습니다.",
    });
  });

  it("rejects invalid suggestion requests before doing work", async () => {
    const invalid = await suggestRoute.POST(request("/api/topics/suggest", { count: "5" }));
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json() as { error: string }).error, "invalid_count");
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) AS count FROM jobs").get() as { count: number }).count, 0);

    const unknown = await suggestRoute.POST(request("/api/topics/suggest", { extra: true }));
    assert.equal(unknown.status, 400);
    assert.equal((await unknown.json() as { error: string }).error, "unknown_field");
  });

  it("enqueues one durable suggestion invocation and projects it", async () => {
    const category = CATEGORY_OPTIONS[1];
    const first = await suggestRoute.POST(request("/api/topics/suggest", { category }));
    assert.equal(first.status, 202);
    const firstBody = await first.json() as { jobId: number; inserted: boolean };
    assert.equal(firstBody.inserted, true);
    const row = jobs.getJob(firstBody.jobId)!;
    assert.equal(row.type, "topics.suggest");
    assert.equal(row.max_attempts, 2);
    assert.equal(row.resource_key, "topics.suggest");
    assert.match(row.idempotency_key ?? "", /^topics\.suggest:/);
    assert.deepEqual(JSON.parse(row.payload ?? "null"), { category, count: 5 });

    const duplicate = await suggestRoute.POST(request("/api/topics/suggest", {}));
    assert.equal(duplicate.status, 202);
    assert.deepEqual(await duplicate.json(), { jobId: firstBody.jobId, inserted: false });

    const listed = await suggestRoute.GET(
      new Request(`http://localhost/api/topics/suggest?ids=${firstBody.jobId}`)
    );
    const listedBody = await listed.json() as { jobs: { id: number; payload: unknown }[] };
    assert.equal(listedBody.jobs.length, 1);
    assert.equal(listedBody.jobs[0].id, firstBody.jobId);
    assert.deepEqual(listedBody.jobs[0].payload, { category, count: 5 });
  });

  it("validates suggestion list and detail paths", async () => {
    for (const query of ["ids=abc", "ids=1,", "extra=1"]) {
      const response = await suggestRoute.GET(new Request(`http://localhost/api/topics/suggest?${query}`));
      assert.equal(response.status, 400);
    }
    for (const jobId of ["abc", "0", "-1", "1.5"]) {
      const context = { params: Promise.resolve({ jobId }) };
      assert.equal((await suggestJobRoute.GET(new Request("http://localhost"), context)).status, 400);
      assert.equal((await suggestJobRoute.DELETE(new Request("http://localhost"), context)).status, 400);
      assert.equal((await suggestJobRoute.POST(new Request("http://localhost"), context)).status, 400);
    }
  });

  it("cancels and retries suggestion jobs through the feature API", async () => {
    const queued = await suggestRoute.POST(request("/api/topics/suggest", {}));
    const { jobId } = await queued.json() as { jobId: number };
    const context = { params: Promise.resolve({ jobId: String(jobId) }) };
    const cancelled = await suggestJobRoute.DELETE(new Request("http://localhost"), context);
    assert.equal(cancelled.status, 200);
    assert.equal(jobs.getJob(jobId)?.status, "cancelled");

    const retried = await suggestJobRoute.POST(new Request("http://localhost"), context);
    assert.equal(retried.status, 202);
    const retriedBody = await retried.json() as { jobId: number; retryOfId: number };
    assert.equal(retriedBody.retryOfId, jobId);
    assert.notEqual(retriedBody.jobId, jobId);
    assert.equal(jobs.getJob(retriedBody.jobId)?.retry_of_id, jobId);
  });
});

describe("topic deletion guards", () => {
  it("deletes ready topics whose publish attempts were all cancelled", async () => {
    // 캡차 등으로 발행이 실패해 has_post_history만 남은 발행대기 글.
    const topicId = seedTopic("ready", { hasPostHistory: true });
    const draftId = seedDraft(topicId);
    seedPost(draftId, { cancelled: true });

    const listed = await topicsRoute.GET();
    const rows = await listed.json() as { id: number; has_post_history: boolean; has_live_post: boolean }[];
    const row = rows.find((r) => r.id === topicId);
    assert.equal(row?.has_post_history, true);
    assert.equal(row?.has_live_post, false);

    const response = await topicRoute.DELETE(new Request("http://localhost"), {
      params: Promise.resolve({ id: String(topicId) }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(
      dbMod.db().prepare("SELECT COUNT(*) AS c FROM topics WHERE id = ?").get(topicId),
      { c: 0 }
    );
    // 초안도 CASCADE로 함께 사라진다.
    assert.deepEqual(
      dbMod.db().prepare("SELECT COUNT(*) AS c FROM drafts WHERE id = ?").get(draftId),
      { c: 0 }
    );
  });

  it("blocks deletion while a live post or an in-flight publish exists", async () => {
    const liveTopic = seedTopic("ready");
    seedPost(seedDraft(liveTopic), { cancelled: false });
    const live = await topicRoute.DELETE(new Request("http://localhost"), {
      params: Promise.resolve({ id: String(liveTopic) }),
    });
    assert.equal(live.status, 409);
    assert.equal((await live.json() as { error: string }).error, "topic_has_live_post");

    const flightTopic = seedTopic("ready");
    const flightDraft = seedDraft(flightTopic);
    seedPublishItem(flightTopic, flightDraft, "running");
    const flight = await topicRoute.DELETE(new Request("http://localhost"), {
      params: Promise.resolve({ id: String(flightTopic) }),
    });
    assert.equal(flight.status, 409);
    assert.equal((await flight.json() as { error: string }).error, "topic_publish_in_flight");

    const scheduledTopic = seedTopic("scheduled");
    const scheduled = await topicRoute.DELETE(new Request("http://localhost"), {
      params: Promise.resolve({ id: String(scheduledTopic) }),
    });
    assert.equal(scheduled.status, 409);
    assert.equal((await scheduled.json() as { error: string }).error, "topic_not_deletable");
  });
});

function seedTopic(status: string, opts: { hasPostHistory?: boolean } = {}) {
  const result = dbMod
    .db()
    .prepare(
      `INSERT INTO topics (title, category, difficulty, status, has_post_history)
       VALUES (?, ?, 1, ?, ?)`
    )
    .run(`주제 ${status}`, CATEGORY_OPTIONS[0], status, opts.hasPostHistory ? 1 : 0);
  return Number(result.lastInsertRowid);
}

function seedDraft(topicId: number) {
  const result = dbMod
    .db()
    .prepare("INSERT INTO drafts (topic_id, title, body_md) VALUES (?, '초안', '본문')")
    .run(topicId);
  return Number(result.lastInsertRowid);
}

function seedPost(draftId: number, opts: { cancelled: boolean }) {
  dbMod
    .db()
    .prepare(
      `INSERT INTO posts (draft_id, tistory_url, scheduled_at, published_at, cancelled_at)
       VALUES (?, NULL, '2026-08-01T00:00:00.000Z', NULL, ?)`
    )
    .run(draftId, opts.cancelled ? "2026-07-26 00:00:00" : null);
}

function seedPublishItem(topicId: number, draftId: number, status: string) {
  const job = dbMod
    .db()
    .prepare("INSERT INTO jobs (type, status, queue_version) VALUES ('publish.run', 'running', 1)")
    .run();
  dbMod
    .db()
    .prepare(
      `INSERT INTO publish_job_items
         (job_id, position, draft_id, topic_id, title, category, scheduled_at, payload, status)
       VALUES (?, 0, ?, ?, '제목', ?, '2026-08-01T00:00:00.000Z', '{}', ?)`
    )
    .run(Number(job.lastInsertRowid), draftId, topicId, CATEGORY_OPTIONS[0], status);
}

function request(url: string, body: Record<string, unknown>) {
  return rawRequest(url, JSON.stringify(body));
}

function rawRequest(url: string, body: string) {
  return new Request(`http://localhost${url}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}
