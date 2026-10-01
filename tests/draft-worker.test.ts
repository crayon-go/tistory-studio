import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import type { GeneratedThumbnailCandidate } from "../src/lib/thumbnails";
import { validThumbnailCandidate } from "./thumbnail-test-utils";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-draft-worker-"));
process.env.TISTORY_DATA_DIR = tmpDir;
process.env.TISTORY_BLOG_URL = "https://example.tistory.com";
let NonRetryableJobError: typeof import("../src/lib/job-worker").NonRetryableJobError;

let dbMod: typeof import("../src/lib/db");
let jobs: typeof import("../src/lib/jobs");
let draftRoute: typeof import("../src/app/api/draft/[topicId]/route");
let jobRoute: typeof import("../src/app/api/draft/jobs/[jobId]/route");
let draftWorker: typeof import("../src/lib/draft-worker");

let testCandidate: GeneratedThumbnailCandidate;
let draftJobs: typeof import("../src/lib/draft-jobs");
let repairMod: typeof import("../src/lib/draft-repair");
let editorialMod: typeof import("../src/lib/draft-editorial");

before(async () => {
  ({ NonRetryableJobError } = await import("../src/lib/job-worker"));
  dbMod = await import("../src/lib/db");
  assert.equal(dbMod.dataDir(), tmpDir);
  jobs = await import("../src/lib/jobs");
  draftRoute = await import("../src/app/api/draft/[topicId]/route");
  jobRoute = await import("../src/app/api/draft/jobs/[jobId]/route");
  draftWorker = await import("../src/lib/draft-worker");
  draftJobs = await import("../src/lib/draft-jobs");
  repairMod = await import("../src/lib/draft-repair");
  editorialMod = await import("../src/lib/draft-editorial");
  testCandidate = await validThumbnailCandidate();
});

beforeEach(() => {
  dbMod.db().exec(
    "DELETE FROM editorial_feedback_stats; DELETE FROM editorial_repair_receipts; DELETE FROM draft_editorial_reviews; DELETE FROM usage_events; DELETE FROM content_experiments; DELETE FROM draft_thumbnails; DELETE FROM draft_versions; DELETE FROM drafts; DELETE FROM jobs; DELETE FROM topics;"
  );
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function insertTopic(status = "queued") {
  const result = dbMod.db()
    .prepare("INSERT INTO topics (title, keyword, category, status) VALUES (?, ?, ?, ?)")
    .run("테스트 주제", "테스트", "AI", status);
  return Number(result.lastInsertRowid);
}

function dependencies(): import("../src/lib/draft-worker").DraftWorkerDependencies {
  return {
    async generateDraft(_topic, signal, onProgress) {
      signal.throwIfAborted();
      onProgress(1200);
      return {
        draft: {
          title: "생성 제목",
          meta_description: "설명",
          tags: ["태그"],
          body_md: "## 본문\n\n내용",
        },
        usage: {
          inputTokens: 10,
          outputTokens: 20,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
        },
      };
    },
    async humanize(input) {
      input.signal.throwIfAborted();
      input.onProgress(input.bodyMd.length);
      return {
        body_md: input.bodyMd,
        changeRate: 0,
        rolledBack: false,
        selfCheckPassed: true,
        selfCheckNotes: ["통과"],
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
        },
      };
    },
    async *generateThumbnails() {
      yield { key: "main", status: "failed", error: "test skip" };
    },
  };
}

describe("draft durable enqueue and APIs", () => {
  it("atomically sets drafting and deduplicates repeated enqueue", async () => {
    const topicId = insertTopic();
    const first = await draftRoute.POST(
      new Request(`http://localhost/api/draft/${topicId}`, { method: "POST" }),
      { params: Promise.resolve({ topicId: String(topicId) }) }
    );
    assert.equal(first.status, 202);
    const firstBody = await first.json() as { jobId: number; inserted: boolean };
    assert.equal(firstBody.inserted, true);

    const duplicate = await draftRoute.POST(
      new Request(`http://localhost/api/draft/${topicId}`, { method: "POST" }),
      { params: Promise.resolve({ topicId: String(topicId) }) }
    );
    assert.equal(duplicate.status, 202);
    const duplicateBody = await duplicate.json() as { jobId: number; inserted: boolean };
    assert.deepEqual(duplicateBody, { jobId: firstBody.jobId, inserted: false });
    assert.equal(
      (dbMod.db().prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as { status: string }).status,
      "drafting"
    );
    assert.equal(
      (dbMod.db().prepare("SELECT COUNT(*) AS count FROM jobs").get() as { count: number }).count,
      1
    );
  });

  it("projects persisted detail and recovers a pending cancellation", async () => {
    const topicId = insertTopic("drafting");
    const queued = jobs.enqueueJob(
      "draft",
      { topicId, expectedDraft: null },
      { idempotencyKey: `draft:${topicId}`, availableAtMs: 0 }
    );
    const claim = jobs.claimJob({ id: queued.job.id, owner: "test", nowMs: 1, leaseMs: 1000 });
    assert.ok(claim);
    jobs.updateJobProgress(claim.id, claim.lease_token, {
      percent: 25,
      detail: {
        topicId,
        draftId: null,
        phase: "humanizing",
        startedAt: 1,
        outputTokens: 1200,
        outputChars: 1000,
        estimatedTotal: 5000,
        lastTokenAt: 2,
        thumbsDone: 0,
        thumbsFailed: 0,
        thumbsTotal: 1,
      },
    });
    const view = draftJobs.projectDraftJob(jobs.getJob(claim.id)!);
    assert.equal(view.progress?.phase, "humanizing");
    jobs.failJob(claim.id, claim.lease_token, "reset", { retryable: false });

    dbMod.db().prepare("UPDATE topics SET status = 'queued' WHERE id = ?").run(topicId);
    const pending = jobs.enqueueJob(
      "draft",
      { topicId, expectedDraft: null },
      { idempotencyKey: `draft:${topicId}:pending` }
    );
    dbMod.db().prepare("UPDATE topics SET status = 'drafting' WHERE id = ?").run(topicId);
    const cancelled = await jobRoute.DELETE(
      new Request(`http://localhost/api/draft/jobs/${pending.job.id}`, { method: "DELETE" }),
      { params: Promise.resolve({ jobId: String(pending.job.id) }) }
    );
    assert.equal(cancelled.status, 202);
    assert.equal(jobs.getJob(pending.job.id)?.status, "cancelled");
    assert.equal(
      (dbMod.db().prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as { status: string }).status,
      "queued"
    );
  });

  it("rejects invalid draft job paths before lookup", async () => {
    for (const jobId of ["abc", "0", "-1", "1.5"]) {
      const context = { params: Promise.resolve({ jobId }) };
      const detail = await jobRoute.GET(new Request("http://localhost"), context);
      assert.equal(detail.status, 400);
      assert.equal((await detail.json() as { error: string }).error, "invalid_job_id");
      const cancelled = await jobRoute.DELETE(new Request("http://localhost", { method: "DELETE" }), context);
      assert.equal(cancelled.status, 400);
    }
  });
});

describe("draft worker handler", () => {
  it("assembles repaired-topic links before one editorial evaluation and keeps its verdict current", async () => {
    const conn = dbMod.db();
    for (const [title, url] of [
      ["Claude 가이드", "https://example.tistory.com/101"],
      ["Docker 가이드", "https://example.tistory.com/102"],
      ["Gemini 가이드", "https://example.tistory.com/103"],
      ["Rust 가이드", "https://example.tistory.com/104"],
    ]) {
      const topicId = conn.prepare("INSERT INTO topics (title, category, status) VALUES (?, 'AI', 'published')").run(title).lastInsertRowid;
      const draftId = conn.prepare("INSERT INTO drafts (topic_id, title, body_md) VALUES (?, ?, '')").run(topicId, title).lastInsertRowid;
      conn.prepare("INSERT INTO posts (draft_id, tistory_url) VALUES (?, ?)").run(draftId, url);
    }
    const topicId = insertTopic("drafting");
    conn.prepare("UPDATE topics SET title = 'Claude 사용법', keyword = 'Claude' WHERE id = ?").run(topicId);
    const queued = jobs.enqueueJob("draft", { topicId, expectedDraft: null }, { availableAtMs: 0 });
    const claim = jobs.claimJob({ id: queued.job.id, owner: "test", nowMs: 10, leaseMs: 10_000 });
    assert.ok(claim);
    const deps = dependencies();
    const generate = deps.generateDraft;
    deps.generateDraft = async (...args) => {
      const prompt = draftWorker.buildUserPrompt(args[0]);
      assert.match(prompt, /https:\/\/example.tistory.com\/101/);
      assert.doesNotMatch(prompt, /https:\/\/example.tistory.com\/102/);
      const value = await generate(...args);
      return {
        ...value,
        draft: { ...value.draft, title: "Claude 사용법", body_md: "Claude 본문\n\n## 함께 보면 좋은 글\n- [Gemini 가이드](https://example.tistory.com/103)\n" },
        provenance: { evidenceBundle: { policyVersion: "2026-07-content-safety-v1", collectedAt: "2026-07-12", entries: [] }, collectionErrors: [], generatedAt: "2026-07-12", modelId: "test" },
      };
    };
    deps.repairDraft = async ({ draftId, expectedRevision }) => {
      const row = conn.prepare("SELECT body_md FROM drafts WHERE id = ?").get(draftId) as { body_md: string };
      assert.doesNotMatch(row.body_md, /함께 보면 좋은 글/);
      conn.prepare("UPDATE drafts SET title = 'Rust 설정', body_md = ?, revision = revision + 1 WHERE id = ?")
        .run("Docker 네트워크를 구성합니다.\n\n## 함께 보면 좋은 글\n- [Gemini 가이드](https://example.tistory.com/103)\n", draftId);
      const { inheritDraftContentAudit } = await import("../src/lib/content-audit-store");
      inheritDraftContentAudit(conn, draftId, expectedRevision, expectedRevision + 1);
      return { draftId, sourceRevision: expectedRevision, resultRevision: expectedRevision + 1, qualityState: "PASSED", changed: true, attempts: 1, remainingBlocks: [], imageRegenerated: false };
    };
    let editorialCalls = 0;
    let evaluationCalls = 0;
    let reviewedBody = "";
    deps.editorialReview = async ({ draftId, expectedRevision, signal }) => {
      editorialCalls++;
      assert.equal(expectedRevision, 2);
      return editorialMod.reviewDraft({ draftId, expectedRevision }, {
        evaluate: async ({ content }) => {
          evaluationCalls++;
          reviewedBody = content.bodyMd;
          assert.equal(content.title, "Rust 설정");
          assert.equal((reviewedBody.match(/## 함께 보면 좋은 글/g) ?? []).length, 1);
          assert.match(reviewedBody, /https:\/\/example.tistory.com\/102/);
          assert.match(reviewedBody, /https:\/\/example.tistory.com\/104/);
          assert.doesNotMatch(reviewedBody, /Claude|Gemini/);
          return `<evaluation>${JSON.stringify({
            scores: { taskCompletion: 4, factualDiscipline: 4, titleAlignment: 4, nonDeveloperFit: 4, naturalness: 4, structure: 4 },
            findings: [], verdict: "PASS", confidence: 0.9,
          })}</evaluation>`;
        },
        repair: async () => { assert.fail("links must not require another model call"); },
      }, { signal });
    };
    let imageBody = "";
    deps.generateThumbnails = async function* (input) {
      assert.equal(input.title, "Rust 설정");
      imageBody = input.bodyFull;
      yield { key: "main", status: "failed", error: "test skip" };
    };
    const warnings: string[] = [];
    const result = await draftWorker.createDraftJobHandler(deps)({
      job: claim, payload: { topicId, expectedDraft: null }, signal: new AbortController().signal, heartbeat: () => true,
      progress: (value) => {
        const warning = (value.detail as { warning?: string } | undefined)?.warning;
        if (warning) warnings.push(warning);
        return true;
      },
    }) as { draftId: number };
    const row = conn.prepare("SELECT title, meta_description, body_md, revision FROM drafts WHERE id = ?").get(result.draftId) as { title: string; meta_description: string; body_md: string; revision: number };
    assert.equal(row.body_md, imageBody);
    assert.equal(row.body_md, reviewedBody);
    assert.equal((row.body_md.match(/## 함께 보면 좋은 글/g) ?? []).length, 1);
    assert.match(row.body_md, /https:\/\/example.tistory.com\/102/);
    assert.match(row.body_md, /https:\/\/example.tistory.com\/104/);
    assert.doesNotMatch(row.body_md, /Claude|Gemini/);
    assert.equal(row.revision, 2);
    assert.ok(conn.prepare("SELECT 1 FROM draft_content_audits WHERE draft_id = ? AND draft_revision = ?").get(result.draftId, row.revision));
    assert.equal(editorialCalls, 1);
    assert.equal(evaluationCalls, 1);
    assert.deepEqual(warnings, []);
    assert.equal(editorialMod.currentEditorialReview(conn, {
      draftId: result.draftId, title: row.title, metaDescription: row.meta_description, bodyMd: row.body_md,
    })?.verdict, "PASS");
  });

  it("does not reassemble links after editorial changes the reviewed content", async () => {
    const conn = dbMod.db();
    const sourceTopic = insertTopic("published");
    const sourceDraft = conn.prepare("INSERT INTO drafts (topic_id, title) VALUES (?, 'Docker 가이드')").run(sourceTopic).lastInsertRowid;
    conn.prepare("INSERT INTO posts (draft_id, tistory_url) VALUES (?, 'https://example.tistory.com/501')").run(sourceDraft);
    const topicId = insertTopic("drafting");
    const queued = jobs.enqueueJob("draft", { topicId, expectedDraft: null }, { availableAtMs: 0 });
    const claim = jobs.claimJob({ id: queued.job.id, owner: "test", nowMs: 10, leaseMs: 10_000 });
    assert.ok(claim);
    const deps = dependencies();
    const generate = deps.generateDraft;
    deps.generateDraft = async (...args) => {
      const value = await generate(...args);
      return {
        ...value, draft: { ...value.draft, body_md: "Docker 네트워크 설정" },
        provenance: { evidenceBundle: { policyVersion: "2026-07-content-safety-v1", collectedAt: "2026-07-12", entries: [] }, collectionErrors: [], generatedAt: "2026-07-12", modelId: "test" },
      };
    };
    const reviewedBody = "Docker 네트워크 설정\n\n## 함께 보면 좋은 글\n- [편집 평가에서 선택한 제목](https://example.tistory.com/501)\n";
    deps.editorialReview = async ({ draftId, expectedRevision }) => {
      const row = conn.prepare("SELECT body_md FROM drafts WHERE id = ?").get(draftId) as { body_md: string };
      assert.match(row.body_md, /\[Docker 가이드\]/);
      conn.prepare("UPDATE drafts SET body_md = ?, revision = revision + 1 WHERE id = ?").run(reviewedBody, draftId);
      return { draftId, sourceRevision: expectedRevision, resultRevision: expectedRevision + 1, verdict: "PASS", confidence: 1, changed: true, repairOutcome: "repaired", reviewIds: [] };
    };
    deps.generateThumbnails = async function* (input) {
      assert.equal(input.bodyFull, reviewedBody);
      yield { key: "main", status: "failed", error: "test skip" };
    };
    const result = await draftWorker.createDraftJobHandler(deps)({ job: claim, payload: { topicId, expectedDraft: null }, signal: new AbortController().signal, heartbeat: () => true, progress: () => true }) as { draftId: number };
    assert.deepEqual(conn.prepare("SELECT body_md, revision FROM drafts WHERE id = ?").get(result.draftId), { body_md: reviewedBody, revision: 2 });
  });

  it("ranks the humanized generated body rather than the original topic", async () => {
    const sourceTopic = insertTopic("published");
    const conn = dbMod.db();
    const sourceDraft = conn.prepare("INSERT INTO drafts (topic_id, title) VALUES (?, 'Docker 가이드')").run(sourceTopic).lastInsertRowid;
    conn.prepare("INSERT INTO posts (draft_id, tistory_url) VALUES (?, 'https://example.tistory.com/501')").run(sourceDraft);
    const topicId = insertTopic("drafting");
    const queued = jobs.enqueueJob("draft", { topicId, expectedDraft: null }, { availableAtMs: 0 });
    const claim = jobs.claimJob({ id: queued.job.id, owner: "test", nowMs: 10, leaseMs: 10_000 });
    assert.ok(claim);
    const deps = dependencies();
    const humanize = deps.humanize;
    deps.humanize = async (input) => ({ ...(await humanize(input)), body_md: "Docker 네트워크 설정" });
    const result = await draftWorker.createDraftJobHandler(deps)({ job: claim, payload: { topicId, expectedDraft: null }, signal: new AbortController().signal, heartbeat: () => true, progress: () => true }) as { draftId: number };
    const row = conn.prepare("SELECT body_md FROM drafts WHERE id = ?").get(result.draftId) as { body_md: string };
    assert.match(row.body_md, /\[Docker 가이드\]\(https:\/\/example.tistory.com\/501\)/);
  });

  it("passes persisted reader intent, evidence needs, and freshness to generation", async () => {
    const topicId = insertTopic("drafting");
    const metadata = {
      reader_problem: "회의록에서 실행 항목 찾기", search_intent: "howto",
      evidence_required: "공식 내보내기 문서", why_now: "업무 절차 개선",
      freshness_class: "evergreen", expires_at: null,
    };
    dbMod.db().prepare("UPDATE topics SET reader_problem = ?, search_intent = ?, evidence_required = ?, why_now = ?, freshness_class = ?, expires_at = ? WHERE id = ?")
      .run(...Object.values(metadata), topicId);
    const queued = jobs.enqueueJob("draft", { topicId, expectedDraft: null }, { availableAtMs: 0 });
    const claim = jobs.claimJob({ id: queued.job.id, owner: "test", nowMs: 10, leaseMs: 10_000 });
    assert.ok(claim);
    const deps = dependencies();
    const generate = deps.generateDraft;
    deps.generateDraft = async (topic, ...args) => {
      for (const [key, value] of Object.entries(metadata)) assert.equal(topic[key as keyof typeof topic], value);
      const prompt = draftWorker.buildUserPrompt(topic);
      for (const [key, value] of Object.entries(metadata)) {
        assert.ok(prompt.includes(key));
        if (value) assert.ok(prompt.includes(value));
      }
      assert.match(prompt, /검증된 사실이 아닙니다/);
      return generate(topic, ...args);
    };
    await draftWorker.createDraftJobHandler(deps)({ job: claim, payload: { topicId, expectedDraft: null }, signal: new AbortController().signal, heartbeat: () => true, progress: () => true });
  });

  it("rejects expired queued jobs before any model or image call and recovers state", async () => {
    for (const status of ["drafting", "queued"]) {
      const topicId = insertTopic(status);
      dbMod.db().prepare("UPDATE topics SET expires_at = '2000-01-01T00:00:00Z' WHERE id = ?").run(topicId);
      const queued = jobs.enqueueJob("draft", { topicId, expectedDraft: null }, { availableAtMs: 0 });
      const claim = jobs.claimJob({ id: queued.job.id, owner: "test", nowMs: 10, leaseMs: 10_000 });
      assert.ok(claim);
      const deps = dependencies();
      deps.generateDraft = async () => { assert.fail("expired topic must not generate content"); };
      deps.generateThumbnails = async function* () { assert.fail("expired topic must not generate images"); };
      await assert.rejects(() => draftWorker.createDraftJobHandler(deps)({ job: claim, payload: { topicId, expectedDraft: null }, signal: new AbortController().signal, heartbeat: () => true, progress: () => true }), NonRetryableJobError);
      assert.deepEqual(dbMod.db().prepare("SELECT status FROM topics WHERE id = ?").get(topicId), { status: "queued" });
      assert.equal(dbMod.db().prepare("SELECT 1 FROM drafts WHERE topic_id = ?").get(topicId), undefined);
    }
  });

  it("persists a draft, reports all phases, and finishes in review", async () => {
    const topicId = insertTopic("drafting");
    const queued = jobs.enqueueJob("draft", { topicId, expectedDraft: null }, { availableAtMs: 0 });
    const claim = jobs.claimJob({ id: queued.job.id, owner: "test", nowMs: 10, leaseMs: 10_000 });
    assert.ok(claim);
    const phases: string[] = [];
    const handler = draftWorker.createDraftJobHandler(dependencies());
    const result = await handler({
      job: claim,
      payload: { topicId, expectedDraft: null },
      signal: new AbortController().signal,
      heartbeat: () => true,
      progress(value) {
        const detail = value.detail as { phase?: string } | undefined;
        if (detail?.phase) phases.push(detail.phase);
        return true;
      },
    }) as { draftId: number };
    assert.ok(result.draftId > 0);
    assert.deepEqual([...new Set(phases)], ["drafting", "humanizing", "thumbnailing"]);
    const topic = dbMod.db().prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as { status: string };
    assert.equal(topic.status, "review");
    const draft = dbMod.db().prepare("SELECT title, revision FROM drafts WHERE id = ?").get(result.draftId) as {
      title: string;
      revision: number;
    };
    assert.deepEqual(draft, { title: "생성 제목", revision: 0 });
  });

  it("keeps the current-policy audit current across automatic thumbnail selection", async () => {
    const topicId = insertTopic("drafting");
    const queued = jobs.enqueueJob("draft", { topicId, expectedDraft: null }, { availableAtMs: 0 });
    const claim = jobs.claimJob({ id: queued.job.id, owner: "test", nowMs: 10, leaseMs: 10_000 });
    assert.ok(claim);
    const deps = dependencies();
    const generate = deps.generateDraft;
    deps.generateDraft = async (...args) => ({
      ...(await generate(...args)),
      provenance: {
        evidenceBundle: {
          policyVersion: "2026-07-content-safety-v1",
          collectedAt: "2026-07-12T00:00:00.000Z",
          entries: [],
        },
        collectionErrors: [],
        generatedAt: "2026-07-12T00:00:00.000Z",
        modelId: "test-model",
      },
    });
    deps.generateThumbnails = async function* () {
      yield {
        key: "main",
        status: "done" as const,
        candidate: testCandidate,
      };
    };

    const result = await draftWorker.createDraftJobHandler(deps)({
      job: claim,
      payload: { topicId, expectedDraft: null },
      signal: new AbortController().signal,
      heartbeat: () => true,
      progress: () => true,
    }) as { draftId: number };
    const draft = dbMod.db().prepare("SELECT revision, selected_thumbnail_key FROM drafts WHERE id = ?")
      .get(result.draftId) as { revision: number; selected_thumbnail_key: string };
    assert.deepEqual(draft, { revision: 1, selected_thumbnail_key: "main" });
    const audits = dbMod.db().prepare(
      "SELECT draft_revision, policy_version FROM draft_content_audits WHERE draft_id = ? ORDER BY draft_revision"
    ).all(result.draftId);
    assert.deepEqual(audits, [
      { draft_revision: 0, policy_version: "2026-07-content-safety-v1" },
      { draft_revision: 1, policy_version: "2026-07-content-safety-v1" },
    ]);
  });

  it("promotes a finished draft straight to ready without a review step", async () => {
    const draftReady = await import("../src/lib/draft-ready");
    const topicId = insertTopic("drafting");
    const queued = jobs.enqueueJob("draft", { topicId, expectedDraft: null }, { availableAtMs: 0 });
    const claim = jobs.claimJob({ id: queued.job.id, owner: "test", nowMs: Date.now(), leaseMs: 60_000 });
    assert.ok(claim);
    const deps = dependencies();
    deps.generateThumbnails = async function* () {
      yield { key: "main", status: "done" as const, candidate: testCandidate };
    };
    deps.promoteToReady = (draftId) => draftReady.promoteDraftToReady(dbMod.db(), draftId);
    const result = await draftWorker.createDraftJobHandler(deps)({
      job: claim,
      payload: { topicId, expectedDraft: null },
      signal: new AbortController().signal,
      heartbeat: () => true,
      progress: () => true,
    }) as import("../src/lib/draft-jobs").DraftJobResult;
    assert.equal(result.ready, true, result.readyBlocked);
    const topic = dbMod.db().prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as { status: string };
    assert.equal(topic.status, "ready");
  });

  it("keeps a draft in review with the reason when a publish requirement is missing", async () => {
    const draftReady = await import("../src/lib/draft-ready");
    const topicId = insertTopic("drafting");
    const queued = jobs.enqueueJob("draft", { topicId, expectedDraft: null }, { availableAtMs: 0 });
    const claim = jobs.claimJob({ id: queued.job.id, owner: "test", nowMs: Date.now(), leaseMs: 60_000 });
    assert.ok(claim);
    const deps = dependencies(); // main image generation fails
    deps.promoteToReady = (draftId) => draftReady.promoteDraftToReady(dbMod.db(), draftId);
    const result = await draftWorker.createDraftJobHandler(deps)({
      job: claim,
      payload: { topicId, expectedDraft: null },
      signal: new AbortController().signal,
      heartbeat: () => true,
      progress: () => true,
    }) as import("../src/lib/draft-jobs").DraftJobResult;
    assert.equal(result.ready, false);
    assert.match(result.readyBlocked ?? "", /대표 이미지/);
    const topic = dbMod.db().prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as { status: string };
    assert.equal(topic.status, "review");
  });

  it("repairs a new draft before image generation so the image uses repaired content", async () => {
    const topicId = insertTopic("drafting");
    const queued = jobs.enqueueJob("draft", { topicId, expectedDraft: null }, { availableAtMs: 0 });
    const claim = jobs.claimJob({ id: queued.job.id, owner: "test", nowMs: Date.now(), leaseMs: 60_000 });
    assert.ok(claim);
    const deps = dependencies();
    const generate = deps.generateDraft;
    deps.generateDraft = async (...args) => {
      const value = await generate(...args);
      return {
        ...value,
        draft: { ...value.draft, title: "응답 속도 안내", body_md: "응답은 5~10초 안에 나옵니다." },
        provenance: {
          evidenceBundle: { policyVersion: "2026-07-content-safety-v1", collectedAt: "2026-07-12", entries: [] },
          collectionErrors: [], generatedAt: "2026-07-12", modelId: "test",
        },
      };
    };
    const order: string[] = [];
    deps.repairDraft = async ({ draftId, expectedRevision, signal, assertActive }) => {
      order.push("deterministic");
      return repairMod.repairDraft(
        { draftId, expectedRevision, regenerateImage: false },
        { engine: { rewrite: async ({ content }) => ({ ...content, bodyMd: "응답 속도는 실행 환경에 따라 달라집니다." }) } },
        { signal, assertActive }
      );
    };
    let reviewCalls = 0;
    deps.editorialReview = async ({ draftId, expectedRevision, signal, jobId, leaseToken, progress }) => {
      order.push("editorial");
      return editorialMod.reviewDraft({ draftId, expectedRevision }, {
        evaluate: async () => `<evaluation>${JSON.stringify({
          scores: { taskCompletion: 4, factualDiscipline: 4, titleAlignment: 4, nonDeveloperFit: 4, naturalness: 4, structure: 4 },
          findings: reviewCalls++ === 0 ? [{ code: "verification_incomplete", severity: "block", detail: "확인 단계 필요" }] : [],
          verdict: reviewCalls === 1 ? "REPAIRABLE" : "PASS",
          confidence: 0.9,
        })}</evaluation>`,
        repair: async () => `<patches>${JSON.stringify([{ operation: "append_section", heading: "결과 확인", markdown: "변경 뒤 같은 작업을 다시 실행해 정상 결과가 나오는지 확인합니다." }])}</patches>`,
      }, { signal, jobId, leaseToken, progress });
    };
    let imageTitle = "";
    let imageBody = "";
    deps.generateThumbnails = async function* (context) {
      order.push("image");
      imageTitle = context.title;
      imageBody = context.bodyFull;
      yield { key: "main", status: "failed" as const, error: "test skip" };
    };
    await draftWorker.createDraftJobHandler(deps)({
      job: claim, payload: { topicId, expectedDraft: null }, signal: new AbortController().signal,
      heartbeat: () => true, progress: () => true,
    });
    assert.equal(imageTitle, "응답 속도 안내");
    assert.equal(imageBody.includes("5~10초"), false);
    assert.equal(imageBody.includes("실행 환경에 따라"), true);
    assert.equal(imageBody.includes("결과 확인"), true);
    assert.deepEqual(order, ["deterministic", "editorial", "image"]);
  });

  it("recovers topic state when cancelled before commit", async () => {
    const topicId = insertTopic("drafting");
    const queued = jobs.enqueueJob("draft", { topicId, expectedDraft: null }, { availableAtMs: 0 });
    const claim = jobs.claimJob({ id: queued.job.id, owner: "test", nowMs: 10, leaseMs: 10_000 });
    assert.ok(claim);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => draftWorker.createDraftJobHandler(dependencies())({
      job: claim,
      payload: { topicId, expectedDraft: null },
      signal: controller.signal,
      heartbeat: () => true,
      progress: () => true,
    }));
    assert.equal(
      (dbMod.db().prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as { status: string }).status,
      "queued"
    );
  });

  it("resumes a pre-commit job after a worker lease retry", async () => {
    const topicId = insertTopic("queued");
    const queued = jobs.enqueueJob(
      "draft",
      { topicId, expectedDraft: null },
      { availableAtMs: 0, maxAttempts: 2 }
    );
    dbMod.db().prepare("UPDATE jobs SET attempts = 1 WHERE id = ?").run(queued.job.id);
    const claim = jobs.claimJob({ id: queued.job.id, owner: "retry", nowMs: 10, leaseMs: 10_000 });
    assert.ok(claim);

    const handler = draftWorker.createDraftJobHandler(dependencies());
    const result = await handler({
      job: claim,
      payload: { topicId, expectedDraft: null },
      signal: new AbortController().signal,
      heartbeat: () => true,
      progress: () => true,
    });

    assert.equal(typeof (result as { draftId: number }).draftId, "number");
    assert.equal(
      (dbMod.db().prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as { status: string }).status,
      "review"
    );
  });

  it("does not overwrite a concurrently edited regeneration", async () => {
    const topicId = insertTopic("drafting");
    const inserted = dbMod.db()
      .prepare("INSERT INTO drafts (topic_id, title, body_md, revision) VALUES (?, ?, ?, 0)")
      .run(topicId, "기존", "기존 본문");
    const draftId = Number(inserted.lastInsertRowid);
    dbMod.db().prepare("UPDATE drafts SET title = '사용자 편집', revision = 1 WHERE id = ?").run(draftId);
    const queued = jobs.enqueueJob("draft", {
      topicId,
      expectedDraft: { id: draftId, revision: 0 },
    }, { availableAtMs: 0 });
    const claim = jobs.claimJob({ id: queued.job.id, owner: "test", nowMs: 10, leaseMs: 10_000 });
    assert.ok(claim);
    await assert.rejects(() => draftWorker.createDraftJobHandler(dependencies())({
      job: claim,
      payload: { topicId, expectedDraft: { id: draftId, revision: 0 } },
      signal: new AbortController().signal,
      heartbeat: () => true,
      progress: () => true,
    }), /덮어쓰기를 중단/);
    const draft = dbMod.db().prepare("SELECT title, revision FROM drafts WHERE id = ?").get(draftId);
    assert.deepEqual(draft, { title: "사용자 편집", revision: 1 });
    assert.equal(
      (dbMod.db().prepare("SELECT COUNT(*) AS count FROM draft_versions").get() as { count: number }).count,
      0
    );
  });
});
