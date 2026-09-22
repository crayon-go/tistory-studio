import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, it } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { EditorialContext } from "../src/lib/editorial-review";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-model-integration-"));
process.env.TISTORY_DATA_DIR = root;
process.env.TISTORY_BLOG_URL = "https://example.tistory.com";
process.env.AWS_BEARER_TOKEN_BEDROCK = "offline-test-only";
process.env.BEDROCK_REGION = "us-east-1";
let dbModule: typeof import("../src/lib/db");
before(async () => {
  dbModule = await import("../src/lib/db");
  dbModule.db();
});
after(() => {
  dbModule.closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

for (const output of ["valid", "malformed", "processing-deadline"] as const) {
  it(`draft generation passes collection failures to the prompt and validates ${output} output inside its deadline`, async (t) => {
    const { defaultDraftWorkerDependencies } = await import("../src/lib/draft-worker");
    const { anthropic } = await import("../src/lib/anthropic");
    const fetchMock = t.mock.method(globalThis, "fetch", async () => { throw new Error('offline source failure "quoted"'); });
    let now = 0;
    t.mock.method(performance, "now", () => now);
    let prompt = "";
    const streamMock = t.mock.method(anthropic().messages, "stream", (params: { messages: { content: string }[] }) => {
      prompt = params.messages[0].content;
      return {
        on() {},
        async finalMessage() {
          return {
            stop_reason: "end_turn",
            get content() {
              if (output === "processing-deadline") now = 600_001;
              return [{ type: "text", text: output === "malformed" ? "<title>Incomplete</title>" :
                "<title>Title</title><meta>Meta</meta><tags>Node,tools</tags><body>Body</body>" }];
            },
            usage: { input_tokens: 1, output_tokens: 1 },
          };
        },
      };
    });
    const pending = defaultDraftWorkerDependencies.generateDraft({
      id: 1, title: "Node.js", keyword: "Node.js", category: "Test", difficulty: 1, status: "drafting",
    }, new AbortController().signal, () => {});
    if (output === "valid") {
      const generated = await pending;
      assert.equal(generated.draft.body_md, "Body");
      assert.ok(generated.provenance?.collectionErrors.some((error) => error.includes("offline source failure")));
      assert.ok(prompt.includes(JSON.stringify({ collection_errors: generated.provenance!.collectionErrors })));
    } else {
      await assert.rejects(pending, output === "processing-deadline" ? { name: "TimeoutError" } : /title=/);
    }
    assert.ok(fetchMock.mock.callCount() > 0);
    assert.equal(streamMock.mock.callCount(), 1, "parsing failures must not trigger transport retries");
    assert.match(prompt, /collection_errors.*source collection failures/);
    assert.match(prompt, /offline source failure/);
  });
}

for (const cancel of [false, true]) {
  it(`health aborts its Bedrock request on ${cancel ? "client cancellation" : "the existing five-second deadline"}`, async (t) => {
    const { GET } = await import("../src/app/api/health/route");
    const { anthropic, DRAFT_MODEL_ID } = await import("../src/lib/anthropic");
    t.mock.method(globalThis, "fetch", async () => new Response("offline fixture"));
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const parent = new AbortController();
    let requestSignal!: AbortSignal;
    let dispatched!: () => void;
    const started = new Promise<void>((resolve) => { dispatched = resolve; });
    const create = t.mock.method(anthropic().messages, "create", (params: { model: string }, options: { signal: AbortSignal; timeout: number; maxRetries: number }) => {
      assert.equal(params.model, DRAFT_MODEL_ID);
      assert.equal(options.timeout, 5000);
      assert.equal(options.maxRetries, 0);
      requestSignal = options.signal;
      dispatched();
      return new Promise<never>((_, reject) => {
        requestSignal.addEventListener("abort", () => reject(requestSignal.reason), { once: true });
      });
    });
    const pending = GET(new Request("http://localhost/api/health?refresh=1", { signal: parent.signal }));
    await started;
    await nextTurn();
    t.mock.timers.tick(4999);
    assert.equal(requestSignal.aborted, false);
    if (cancel) parent.abort(new Error("client disconnected"));
    else t.mock.timers.tick(1);
    const body = await (await pending).json() as { services: { id: string; status: string; detail: string }[] };
    const health = body.services.find((service) => service.id === "bedrock");
    assert.equal(health?.status, "down");
    assert.match(health!.detail, cancel ? /client disconnected/ : /deadline exceeded/);
    assert.equal(requestSignal.aborted, true);
    assert.equal(create.mock.callCount(), 1);
  });
}

it("worker preserves actual generation identity and fresh repair errors through link inheritance and editorial context", async () => {
  const { createDraftJobHandler } = await import("../src/lib/draft-worker");
  const { repairDraft } = await import("../src/lib/draft-repair");
  const { reviewDraft } = await import("../src/lib/draft-editorial");
  const { enqueueJob, claimJob } = await import("../src/lib/jobs");
  const { CONTENT_POLICY_VERSION } = await import("../src/lib/content-policy");
  const conn = dbModule.db();
  const title = "Gemini free vs paid plans";
  const body = "| Plan | Free | Paid |\n|---|---|---|\n| Audience | Personal | Work |";
  const actualModel = "arn:aws:bedrock:us-east-1:000000000000:application-inference-profile/actual-generation";
  const oldError = "original optional source unavailable";
  const freshError = "fresh official source unavailable";
  const relatedTopic = conn.prepare("INSERT INTO topics (title, category, status) VALUES (?, 'AI', 'published')")
    .run("Gemini plans reference").lastInsertRowid;
  const relatedDraft = conn.prepare("INSERT INTO drafts (topic_id, title, body_md) VALUES (?, ?, '')")
    .run(relatedTopic, "Gemini plans reference").lastInsertRowid;
  conn.prepare("INSERT INTO posts (draft_id, tistory_url) VALUES (?, 'https://example.tistory.com/101')").run(relatedDraft);
  const topicId = Number(conn.prepare("INSERT INTO topics (title, keyword, category, status) VALUES (?, 'Gemini plans', 'AI', 'drafting')")
    .run(title).lastInsertRowid);
  const queued = enqueueJob("draft", { topicId, expectedDraft: null });
  const job = claimJob({ id: queued.job.id, owner: "offline-test" });
  assert.ok(job);
  let editorialContext: EditorialContext | undefined;
  let reviewedRevision = -1;
  let evidenceFetches = 0;
  const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0 };
  const result = await createDraftJobHandler({
    generateDraft: async () => ({
      draft: { title, meta_description: "Compare plan audiences.", body_md: body, tags: ["Gemini", "plans"] },
      usage,
      provenance: {
        modelId: actualModel, generatedAt: "2026-09-23T00:00:00Z", collectionErrors: [oldError],
        evidenceBundle: { policyVersion: CONTENT_POLICY_VERSION, collectedAt: "2026-09-23T00:00:00Z", entries: [] },
      },
    }),
    humanize: async ({ bodyMd }) => ({
      body_md: bodyMd, usage, changeRate: 0, rolledBack: false, selfCheckPassed: true, selfCheckNotes: [],
    }),
    repairDraft: ({ draftId, expectedRevision, signal }) => repairDraft({ draftId, expectedRevision, regenerateImage: false }, {
      engine: {
        rewrite: async () => assert.fail("unverified facts must not be rewritten"),
        fetchEvidence: async () => {
          evidenceFetches++;
          return { entries: [], errors: [freshError] };
        },
      },
    }, { signal }),
    editorialReview: ({ draftId, expectedRevision, signal }) => {
      reviewedRevision = expectedRevision;
      return reviewDraft({ draftId, expectedRevision }, {
        evaluate: async ({ context }) => {
          editorialContext = context;
          return `<evaluation>${JSON.stringify({
            scores: { taskCompletion: 4, factualDiscipline: 4, titleAlignment: 4, nonDeveloperFit: 4, naturalness: 4, structure: 4 },
            findings: [], verdict: "PASS", confidence: 0.9,
          })}</evaluation>`;
        },
        repair: async () => assert.fail("research must not trigger editorial rewriting"),
      }, { signal });
    },
    generateThumbnails: async function* () { yield { key: "main", status: "failed", error: "offline fixture" }; },
  })({ job, payload: { topicId, expectedDraft: null }, signal: new AbortController().signal, heartbeat: () => true, progress: () => true }) as { draftId: number };
  assert.equal(evidenceFetches, 1);
  assert.ok(reviewedRevision > 0, "link assembly must inherit the fresh repair audit");
  assert.equal(editorialContext?.generationModelId, actualModel);
  assert.deepEqual(editorialContext?.collectionErrors, [oldError, freshError]);
  const audit = conn.prepare("SELECT model_id, collection_errors FROM draft_content_audits WHERE draft_id = ? AND draft_revision = ?")
    .get(result.draftId, reviewedRevision) as { model_id: string; collection_errors: string };
  assert.equal(audit.model_id, actualModel);
  assert.deepEqual(JSON.parse(audit.collection_errors), [oldError, freshError]);
  assert.deepEqual(conn.prepare("SELECT model FROM usage_events WHERE draft_id = ? AND feature = 'draft'").get(result.draftId), { model: actualModel });
});

for (const timeout of [true, false]) {
  it(`draft humanization ${timeout ? "local deadline rejects without committing fallback" : "ordinary failure retains the existing fallback"}`, async (t) => {
    const { createDraftJobHandler } = await import("../src/lib/draft-worker");
    const { runModelRequest } = await import("../src/lib/model-request");
    const { enqueueJob, claimJob } = await import("../src/lib/jobs");
    const conn = dbModule.db();
    const topicId = Number(conn.prepare("INSERT INTO topics (title, category, status) VALUES ('Offline draft', 'Test', 'drafting')").run().lastInsertRowid);
    const queued = enqueueJob("draft", { topicId, expectedDraft: null });
    const job = claimJob({ id: queued.job.id, owner: "offline-test" });
    assert.ok(job);
    const parent = new AbortController();
    let now = 0;
    let images = 0;
    t.mock.method(performance, "now", () => now);
    const handler = createDraftJobHandler({
      generateDraft: async () => ({
        draft: { title: "Title", meta_description: "Meta", body_md: "Original body.", tags: ["test"] },
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0 },
      }),
      humanize: ({ signal }) => runModelRequest(async () => {
        if (timeout) now = 11;
        throw new Error("ordinary humanization failure");
      }, { signal, timeoutMs: 10 }),
      generateThumbnails: async function* () {
        images++;
        yield { key: "main", status: "failed", error: "offline fixture" };
      },
    });
    const pending = handler({ job, payload: { topicId, expectedDraft: null }, signal: parent.signal, heartbeat: () => true, progress: () => true });
    if (timeout) {
      await assert.rejects(pending, { name: "TimeoutError" });
      assert.equal(conn.prepare("SELECT id FROM drafts WHERE topic_id = ?").get(topicId), undefined);
      assert.equal(conn.prepare("SELECT id FROM usage_events WHERE topic_id = ?").get(topicId), undefined);
      assert.deepEqual(conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId), { status: "queued" });
      assert.equal(images, 0);
    } else {
      await pending;
      assert.deepEqual(conn.prepare("SELECT body_md FROM drafts WHERE topic_id = ?").get(topicId), { body_md: "Original body." });
      assert.equal(images, 1);
    }
    assert.equal(parent.signal.aborted, false, "local deadlines must not require parent cancellation");
  });
}
