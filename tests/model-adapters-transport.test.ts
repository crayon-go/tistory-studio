import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { before, it } from "node:test";
import sharp from "sharp";
import { generateOneSlot } from "../src/lib/thumbnails";
import { PRIMARY_IMAGE_MODEL, FALLBACK_IMAGE_MODEL } from "../src/lib/thumbnails-types";
import { completedModelText } from "../src/lib/anthropic";

// Synthetic test configuration only; the runner strips provider credentials.
before(() => {
  process.env.AWS_BEARER_TOKEN_BEDROCK = "offline-test-only";
  process.env.BEDROCK_REGION = "us-east-1";
  process.env.AZURE_OPENAI_ENDPOINT = "https://images.invalid/openai/v1";
  process.env.AZURE_OPENAI_API_KEY = "offline-test-only";
});

const draft = { title: "Connection", keyword: null, category: "Test", bodyFull: "Check the cable." };
const validText = "<diagnosis>Diagnosis</diagnosis><title>Title</title><meta>Meta</meta><intro>Intro</intro>";
const message = (text: string, stop_reason = "end_turn") => ({
  stop_reason, content: [{ type: "text", text }], usage: { input_tokens: 1, output_tokens: 1 },
});

it("rejects truncated, refused, unfinished and empty completions", () => {
  for (const stop of ["max_tokens", "pause_turn", "refusal", "tool_use"]) {
    assert.throws(() => completedModelText(message(validText, stop)), /Incomplete/);
  }
  assert.throws(() => completedModelText(message("  ")), /missing text/);
  assert.equal(completedModelText(message(validText)), validText);
});

it("preserves raw text across split XML/JSON tokens and rejects malformed blocks", () => {
  for (const text of ["  <result>complete</result>\n", '{"value":"split token"}']) {
    assert.equal(completedModelText({
      stop_reason: "end_turn",
      content: [...text].map((part) => ({ type: "text", text: part })),
    }), text);
  }
  assert.throws(() => completedModelText({ stop_reason: "end_turn", content: [{ type: "text" }] }), /invalid model text block/);
});

it("rewrite passes signal/SDK retry options and rejects missing fields or truncation", async (t) => {
  const { anthropic } = await import("../src/lib/anthropic");
  const { generateRewriteSuggestion } = await import("../src/lib/rewrite-suggest");
  let response = message(validText);
  let requestSignal: AbortSignal | undefined;
  t.mock.method(anthropic().messages, "create", async (_params: unknown, options: { signal: AbortSignal; maxRetries: number }) => {
    requestSignal = options.signal;
    assert.equal(options.maxRetries, 0);
    return response;
  });
  assert.equal(anthropic().maxRetries, 0);
  const input = { url: "https://example.invalid/1", currentTitle: "Title", intro: "Intro", facts: "Facts", queries: [] };
  assert.equal((await generateRewriteSuggestion(input)).title, "Title");
  assert.ok(requestSignal);
  response = message("<title>Title</title>");
  await assert.rejects(generateRewriteSuggestion(input), /Malformed/);
  response = message(validText, "max_tokens");
  await assert.rejects(generateRewriteSuggestion(input), /Incomplete/);
  const controller = new AbortController();
  t.mock.method(anthropic().messages, "create", async (_params: unknown, options: { signal: AbortSignal }) => {
    controller.abort();
    assert.equal(options.signal.aborted, true);
    return message(validText);
  });
  await assert.rejects(generateRewriteSuggestion(input, controller.signal), { name: "AbortError" });
});

it("assist requires a complete result tag and forwards request cancellation", async (t) => {
  const { anthropic } = await import("../src/lib/anthropic");
  const { POST } = await import("../src/app/api/drafts/[id]/assist/route");
  let response = message("plain text must not be accepted");
  const controller = new AbortController();
  let abort = false;
  t.mock.method(anthropic().messages, "create", async (_params: unknown, options: { signal: AbortSignal; maxRetries: number }) => {
    assert.equal(options.maxRetries, 0);
    if (abort) {
      controller.abort();
      assert.equal(options.signal.aborted, true);
    }
    return response;
  });
  const request = () => new Request("http://localhost/api/drafts/1/assist", {
    method: "POST", body: JSON.stringify({ text: "A paragraph long enough for editing." }), signal: controller.signal,
  });
  assert.equal((await POST(request())).status, 500);
  response = message("<result>Complete result</result>", "max_tokens");
  assert.equal((await POST(request())).status, 500);
  response = message("<result>Complete result</result>");
  assert.deepEqual(await (await POST(request())).json(), { result: "Complete result" });
  abort = true;
  assert.equal((await POST(request())).status, 499);
});

for (const adapter of ["assist", "rewrite"] as const) {
  it(`${adapter} rejects a deadline reached during XML parsing, not just text collection`, async (t) => {
    const { anthropic } = await import("../src/lib/anthropic");
    const { POST } = await import("../src/app/api/drafts/[id]/assist/route");
    const { generateRewriteSuggestion } = await import("../src/lib/rewrite-suggest");
    const xml = adapter === "assist" ? "<result>Result</result>" : validText;
    let now = 0;
    let parsed = false;
    t.mock.method(performance, "now", () => now);
    const originalMatch = String.prototype.match;
    t.mock.method(String.prototype, "match", function (this: string, pattern: RegExp) {
      if (String(this) === xml) {
        parsed = true;
        now = adapter === "assist" ? 110_001 : 120_001;
      }
      return originalMatch.call(this, pattern);
    });
    const create = t.mock.method(anthropic().messages, "create", async () => message(xml));
    if (adapter === "assist") {
      const response = await POST(new Request("http://localhost/api/drafts/1/assist", {
        method: "POST", body: JSON.stringify({ text: "A paragraph long enough for editing." }),
      }));
      assert.equal(response.status, 504);
      assert.match((await response.json()).error, /deadline exceeded/);
    } else {
      await assert.rejects(generateRewriteSuggestion({
        url: "https://example.invalid/1", currentTitle: "Title", intro: "Intro", facts: "Facts", queries: [],
      }), { name: "TimeoutError" });
    }
    assert.equal(parsed, true);
    assert.equal(create.mock.callCount(), 1);
  });
}

it("default topic adapter validates required fields and complete blocks before returning", async (t) => {
  const { anthropic } = await import("../src/lib/anthropic");
  const { defaultTopicSuggestWorkerDependencies: deps } = await import("../src/lib/topic-suggest-worker");
  const valid = "<topic><title>Title</title><category>Test</category><opportunity_id>novel</opportunity_id></topic>";
  let xml = valid;
  const stream = t.mock.method(anthropic().messages, "stream", () => ({
    on() {}, finalMessage: async () => message(xml),
  }));
  const generate = () => deps.generate("offline prompt", new AbortController().signal, () => {});
  const result = await generate();
  assert.equal(result.suggestions?.[0].title, "Title");
  for (const invalid of ["", "<topic><title>Title</title></topic>", `${valid}<topic>unfinished`]) {
    xml = invalid;
    await assert.rejects(generate());
  }
  assert.equal(stream.mock.callCount(), 4, "validation failures do not retry within the model call");
});

it("default topic adapter keeps XML parsing inside the overall deadline", async (t) => {
  const { anthropic } = await import("../src/lib/anthropic");
  const { defaultTopicSuggestWorkerDependencies: deps } = await import("../src/lib/topic-suggest-worker");
  const block = "<title>Title</title><category>Test</category><opportunity_id>novel</opportunity_id>";
  let now = 0;
  let parsed = false;
  t.mock.method(performance, "now", () => now);
  const originalMatch = String.prototype.match;
  t.mock.method(String.prototype, "match", function (this: string, pattern: RegExp) {
    if (String(this) === block) {
      parsed = true;
      now = 600_001;
    }
    return originalMatch.call(this, pattern);
  });
  const stream = t.mock.method(anthropic().messages, "stream", () => ({
    on() {}, finalMessage: async () => message(`<topic>${block}</topic>`),
  }));
  await assert.rejects(deps.generate("offline prompt", new AbortController().signal, () => {}), { name: "TimeoutError" });
  assert.equal(parsed, true);
  assert.equal(stream.mock.callCount(), 1);
});

for (const kind of ["http", "type", "length", "stream-size"] as const) {
  it(`rejects Azure URL payload ${kind} errors before processing, preserving primary/fallback routing`, async (t) => {
    t.mock.method(console, "warn", () => {});
    const deployments: string[] = [];
    let cancelled = 0;
    t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/images/generations")) {
        deployments.push(JSON.parse(String(init?.body)).model);
        return Response.json({ data: [{ url: "https://images.invalid/payload" }] });
      }
      return new Response(new ReadableStream({
        start(controller) {
          if (kind === "stream-size") controller.enqueue(new Uint8Array(32 * 1024 * 1024 + 1));
        },
        cancel() { cancelled++; },
      }), {
        status: kind === "http" ? 403 : 200,
        headers: {
          "content-type": kind === "type" ? "text/html" : "image/png",
          ...(kind === "length" ? { "content-length": String(33 * 1024 * 1024) } : {}),
        },
      });
    });
    t.mock.method(sharp.prototype, "toBuffer", () => assert.fail("invalid downloads must not be processed"));
    const result = await generateOneSlot("main", draft);
    assert.equal(result.status, "failed");
    assert.match(result.error!, /Invalid image download|oversized|size limit/);
    assert.deepEqual(deployments, [PRIMARY_IMAGE_MODEL, FALLBACK_IMAGE_MODEL]);
    assert.equal(cancelled, 2);
  });
}

it("cancels an Azure stalled JSON body without fallback or a late result", async (t) => {
  const controller = new AbortController();
  let cancelled = false;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    setImmediate(() => controller.abort());
    return new Response(new ReadableStream({ cancel() { cancelled = true; } }));
  });
  await assert.rejects(generateOneSlot("main", draft, controller.signal), { name: "AbortError" });
  assert.equal(calls, 1);
  assert.equal(cancelled, true);
});

it("cancels Azure fallback 429 backoff without a third generation request", async (t) => {
  t.mock.method(console, "warn", () => {});
  const controller = new AbortController();
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (calls === 2) setImmediate(() => controller.abort());
    return new Response(null, { status: calls === 1 ? 503 : 429 });
  });
  await assert.rejects(generateOneSlot("main", draft, controller.signal), { name: "AbortError" });
  assert.equal(calls, 2);
});

it("does not return an image when cancelled during image processing", async (t) => {
  const controller = new AbortController();
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json({ data: [{ b64_json: Buffer.from("synthetic image").toString("base64") }] });
  });
  t.mock.method(sharp.prototype, "toBuffer", async () => {
    controller.abort();
    return Buffer.from("processed");
  });
  await assert.rejects(generateOneSlot("main", draft, controller.signal), { name: "AbortError" });
  assert.equal(calls, 1);
});

it("rewrite worker forwards cancellation and fences late suggestions before persistence", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-transport-worker-"));
  const previousDir = process.env.TISTORY_DATA_DIR;
  const previousBlog = process.env.TISTORY_BLOG_URL;
  process.env.TISTORY_DATA_DIR = dataDir;
  process.env.TISTORY_BLOG_URL = "https://example.tistory.com";
  const { db, closeDb } = await import("../src/lib/db");
  try {
    const { enqueueRewriteSuggest } = await import("../src/lib/rewrite-jobs");
    const { claimJob } = await import("../src/lib/jobs");
    const { createRewriteSuggestHandler } = await import("../src/lib/rewrite-worker");
    for (const cancel of [true, false]) {
      const taskId = Number(db().prepare(`INSERT INTO content_refresh_tasks
        (page, clicks, impressions, ctr, position, status)
        VALUES (?, 1, 100, 0.01, 5, 'queued')`).run(`https://example.tistory.com/${cancel ? 123 : 124}`).lastInsertRowid);
      const queued = enqueueRewriteSuggest(taskId, null);
      const job = claimJob({ id: queued.job.id, owner: "offline-test" });
      assert.ok(job);
      const controller = new AbortController();
      let usageCalls = 0;
      const handler = createRewriteSuggestHandler({
        fetchPost: async () => ({ title: "Title", intro: "Intro" }),
        queryPage: async () => [],
        isGscAuthorized: () => false,
        suggest: async (_input, signal) => {
          assert.equal(signal, controller.signal);
          if (cancel) controller.abort();
          return { diagnosis: "D", title: "T", meta: "M", intro: "I", usage: { inputTokens: 1, outputTokens: 1 } };
        },
        edit: async () => assert.fail("must not edit"),
        measure: async () => assert.fail("must not measure"),
        usage: () => { usageCalls++; },
      });
      await assert.rejects(handler({
        job, payload: { taskId }, signal: controller.signal,
        progress: () => true, heartbeat: () => false,
      }), cancel ? { name: "AbortError" } : /lease lost/);
      assert.equal(usageCalls, 0);
      assert.deepEqual(db().prepare("SELECT suggestion_revision, suggested_title FROM content_refresh_tasks WHERE id = ?").get(taskId),
        { suggestion_revision: 0, suggested_title: null });
    }
  } finally {
    closeDb();
    if (previousDir === undefined) delete process.env.TISTORY_DATA_DIR;
    else process.env.TISTORY_DATA_DIR = previousDir;
    if (previousBlog === undefined) delete process.env.TISTORY_BLOG_URL;
    else process.env.TISTORY_BLOG_URL = previousBlog;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
