import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { CATEGORY_OPTIONS } from "../src/lib/categories";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-topic-suggest-worker-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let jobs: typeof import("../src/lib/jobs");
let suggestJobs: typeof import("../src/lib/topic-suggest-jobs");
let suggestWorker: typeof import("../src/lib/topic-suggest-worker");

before(async () => {
  dbMod = await import("../src/lib/db");
  jobs = await import("../src/lib/jobs");
  suggestJobs = await import("../src/lib/topic-suggest-jobs");
  suggestWorker = await import("../src/lib/topic-suggest-worker");
});

beforeEach(() => {
  dbMod.db().exec("DELETE FROM usage_events; DELETE FROM job_resource_leases; DELETE FROM jobs; DELETE FROM topics;");
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function dependencies(calls: { count: number }, titles = ["Claude Code 초보자 설정 순서와 확인 방법"]): import("../src/lib/topic-suggest-worker").TopicSuggestWorkerDependencies {
  return {
    async trends() {
      calls.count++;
      return {
        fetchedAt: new Date().toISOString(),
        items: [{ source: "official", text: "Claude Code update", meta: "2026-07-12" }],
        errors: [],
      };
    },
    async gsc() {
      calls.count++;
      return null;
    },
    async competition() {
      calls.count++;
      return { items: [], errors: [] };
    },
    async searchAds() {
      calls.count++;
      return { items: [], errors: [], skipped: true };
    },
    async generate(prompt, signal, onText) {
      calls.count++;
      signal.throwIfAborted();
      onText(1000);
      const opportunityId = prompt.match(/\[(opp_[a-z0-9]+)\]/)?.[1];
      assert.ok(opportunityId);
      return {
        text: titles.map((title, index) => `<topic>
          <opportunity_id>${opportunityId}</opportunity_id>
          <novel_reason>none</novel_reason>
          <title>${title}</title>
          <keyword>${title} 검색</keyword>
          <category>${CATEGORY_OPTIONS[0]}</category>
          <difficulty>${index + 1}</difficulty>
          <reader_problem>비개발자가 도구를 안전하게 시작하는 순서를 알고 싶다</reader_problem>
          <search_intent>howto</search_intent>
          <why_now>공식 업데이트가 공개되어 현재 설정 확인이 필요하다</why_now>
          <freshness_class>evergreen</freshness_class>
          <expires_at>none</expires_at>
          <evidence_required>공식 설치 문서</evidence_required>
          <rationale>테스트 근거</rationale>
        </topic>`).join("\n"),
        usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheCreateTokens: 0 },
      };
    },
    usage(input) {
      dbMod.db().prepare(
        `INSERT INTO usage_events (feature, model, input_tokens, output_tokens)
         VALUES (?, ?, ?, ?)`
      ).run(input.feature, input.model ?? null, input.inputTokens, input.outputTokens);
    },
  };
}

function claimSuggestion(nowMs?: number, leaseMs = 10_000, count = 1) {
  const queued = suggestJobs.enqueueTopicSuggest({ category: CATEGORY_OPTIONS[0], count });
  const claim = jobs.claimJob({
    id: queued.job.id,
    owner: "test",
    nowMs: nowMs ?? Date.now() + 10,
    leaseMs,
  });
  assert.ok(claim);
  return claim;
}

function context(claim: import("../src/lib/jobs").ClaimedJob, signal = new AbortController().signal) {
  return {
    job: claim,
    payload: JSON.parse(claim.payload ?? "null") as unknown,
    signal,
    heartbeat: () => true,
    progress: () => true,
  };
}

describe("topic suggestion worker", () => {
  it("persists suggestions, progress-compatible result metadata, and a fenced receipt", async () => {
    const calls = { count: 0 };
    const claim = claimSuggestion(undefined, 10_000, 2);
    const handler = suggestWorker.createTopicSuggestJobHandler(dependencies(calls, [
      "Claude Code 시작 전 확인할 설정과 준비 순서",
      "Claude Code 기본 기능으로 문서 정리하는 방법",
    ]));
    const result = await handler(context(claim)) as import("../src/lib/topic-suggest-jobs").TopicSuggestResult;

    assert.equal(calls.count, 5);
    assert.equal(result.added, 2);
    assert.equal(result.ids.length, 2);
    assert.deepEqual(
      dbMod.db().prepare("SELECT title FROM topics ORDER BY id").all(),
      [{ title: "Claude Code 시작 전 확인할 설정과 준비 순서" }, { title: "Claude Code 기본 기능으로 문서 정리하는 방법" }]
    );
    assert.deepEqual(JSON.parse(jobs.getJob(claim.id)?.result ?? "null"), result);
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) AS count FROM usage_events").get() as { count: number }).count, 1);
  });

  it("queues a draft job for every committed suggestion in the same transaction", async () => {
    const draftEnqueue = await import("../src/lib/draft-enqueue");
    const calls = { count: 0 };
    const claim = claimSuggestion(undefined, 10_000, 2);
    const deps = dependencies(calls, [
      "Claude Code 시작 전 확인할 설정과 준비 순서",
      "Claude Code 기본 기능으로 문서 정리하는 방법",
    ]);
    deps.enqueueDrafts = (conn, ids) => ids.filter((id) => draftEnqueue.enqueueDraftForTopic(conn, id).kind === "queued").length;
    const result = await suggestWorker.createTopicSuggestJobHandler(deps)(context(claim)) as import("../src/lib/topic-suggest-jobs").TopicSuggestResult;

    assert.equal(result.drafts_enqueued, 2);
    assert.deepEqual(
      dbMod.db().prepare("SELECT DISTINCT status FROM topics").all(),
      [{ status: "drafting" }]
    );
    assert.deepEqual(
      dbMod.db().prepare("SELECT idempotency_key, status FROM jobs WHERE type = 'draft' ORDER BY id").all(),
      result.ids.map((id) => ({ idempotency_key: `draft:${id}`, status: "pending" }))
    );
  });

  it("replays the atomic receipt after lease recovery without rerunning dependencies", async () => {
    const now = Date.now() + 10;
    const calls = { count: 0 };
    const firstClaim = claimSuggestion(now, 10);
    const handler = suggestWorker.createTopicSuggestJobHandler(dependencies(calls));
    const first = await handler(context(firstClaim)) as import("../src/lib/topic-suggest-jobs").TopicSuggestResult;
    assert.equal(calls.count, 5);

    assert.deepEqual(jobs.recoverStaleJobs({ nowMs: now + 20 }), { requeued: 1, failed: 0, cancelled: 0 });
    const secondClaim = jobs.claimJob({ id: firstClaim.id, owner: "retry", nowMs: now + 5_020, leaseMs: 1000 });
    assert.ok(secondClaim);
    const replay = await handler(context(secondClaim)) as import("../src/lib/topic-suggest-jobs").TopicSuggestResult;

    assert.deepEqual(replay, first);
    assert.equal(calls.count, 5);
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) AS count FROM topics").get() as { count: number }).count, 1);
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) AS count FROM usage_events").get() as { count: number }).count, 1);
  });

  it("honors cancellation before side effects", async () => {
    const calls = { count: 0 };
    const claim = claimSuggestion();
    const controller = new AbortController();
    controller.abort(new DOMException("cancelled", "AbortError"));
    await assert.rejects(
      () => suggestWorker.createTopicSuggestJobHandler(dependencies(calls))(context(claim, controller.signal)),
      /cancelled/
    );
    assert.equal(calls.count, 0);
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) AS count FROM topics").get() as { count: number }).count, 0);
    assert.equal(jobs.getJob(claim.id)?.result, null);
  });

  it("deduplicates generated suggestions against existing topics", async () => {
    dbMod.db().prepare(
      "INSERT INTO topics (title, keyword, category, status) VALUES (?, ?, ?, 'queued')"
    ).run("Claude Code 시작 전 확인할 설정과 준비 순서", "Claude Code 시작 설정", CATEGORY_OPTIONS[0]);
    const calls = { count: 0 };
    const claim = claimSuggestion();
    const result = await suggestWorker.createTopicSuggestJobHandler(
      dependencies(calls, [
        "Claude Code 시작 전 확인할 설정과 준비 순서",
        "Claude Code 업데이트 확인 순서와 안전한 적용 방법",
      ])
    )(context(claim)) as import("../src/lib/topic-suggest-jobs").TopicSuggestResult;

    assert.equal(result.added, 1);
    assert.equal(result.skipped_duplicates, 1);
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) AS count FROM topics").get() as { count: number }).count, 2);
  });
});
