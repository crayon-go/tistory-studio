import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { it } from "node:test";
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import { runModelRequest } from "../src/lib/model-request";

const profile = "arn:aws:bedrock:us-east-1:000000000000:application-inference-profile/offline-test";
const params = { model: profile, max_tokens: 20, messages: [{ role: "user" as const, content: "offline" }] };

it("retains the SDK's ten-minute overall tolerance by default", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let requestSignal!: AbortSignal;
  const rejected = assert.rejects(runModelRequest((signal) => {
    requestSignal = signal;
    return new Promise<never>(() => {});
  }), { name: "TimeoutError" });
  t.mock.timers.tick(599_999);
  assert.equal(requestSignal.aborted, false);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(requestSignal.aborted, true);
});

for (const streaming of [false, true]) {
  it(`deadlines cover SDK headers then stalled ${streaming ? "finalMessage" : "JSON body"}, retaining profile ARN routing`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let receivedHeaders!: () => void;
    const headers = new Promise<void>((resolve) => { receivedHeaders = resolve; });
    let requested = "";
    let transportSignal: AbortSignal | undefined;
    const client = new AnthropicBedrock({
      skipAuth: true, awsRegion: "us-east-1", maxRetries: 0,
      fetch: async (url, init) => {
        requested = String(url);
        transportSignal = init?.signal ?? undefined;
        receivedHeaders();
        return new Response(new ReadableStream({
          start(controller) {
            transportSignal?.addEventListener("abort", () => controller.error(transportSignal?.reason), { once: true });
          },
        }), { headers: { "content-type": streaming ? "application/vnd.amazon.eventstream" : "application/json" } });
      },
    });
    const rejected = assert.rejects(runModelRequest(async (signal) => {
      if (streaming) return client.messages.stream(params, { signal, maxRetries: 0 }).finalMessage();
      return await client.messages.create(params, { signal, maxRetries: 0 });
    }, { timeoutMs: 10_000 }), { name: "TimeoutError" });
    await headers;
    await nextTurn();
    t.mock.timers.tick(10_000);
    await rejected;
    assert.equal(transportSignal?.aborted, true);
    assert.equal(decodeURIComponent(new URL(requested).pathname),
      `/model/${profile}/${streaming ? "invoke-with-response-stream" : "invoke"}`);
  });
}

it("aborts promptly during 429 backoff without another attempt", async () => {
  const controller = new AbortController();
  const reason = new Error("operator cancelled");
  let calls = 0;
  const pending = runModelRequest(async () => {
    calls++;
    throw Object.assign(new Error("throttled"), { status: 429 });
  }, { signal: controller.signal, timeoutMs: 10_000, retryDelayMs: 8_000 });
  const rejected = assert.rejects(pending, (error) => error === reason);
  await nextTurn();
  controller.abort(reason);
  await rejected;
  assert.equal(calls, 1);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

it("uses one deadline across retries and backoff", async () => {
  let calls = 0;
  await assert.rejects(runModelRequest(async () => {
    calls++;
    throw Object.assign(new Error("throttled"), { status: 429 });
  }, { timeoutMs: 30, retryDelayMs: 8_000 }), { name: "TimeoutError" });
  assert.equal(calls, 1);
});

it("bounds explicit 429 retries, ignoring Retry-After and provider hints on other failures", async () => {
  for (const status of [429, 500, undefined]) {
    let calls = 0;
    await assert.rejects(runModelRequest(async () => {
      calls++;
      throw Object.assign(new Error("failed"), {
        status, headers: new Headers({ "retry-after": "3600", "x-should-retry": "true" }),
      });
    }, { maxRetries: 2, retryDelayMs: 0, timeoutMs: 1_000 }), /failed/);
    assert.equal(calls, status === 429 ? 3 : 1);
  }
});

it("does not start pre-aborted work", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(runModelRequest(async () => assert.fail("must not dispatch"),
    { signal: controller.signal }), { name: "AbortError" });
});

it("rejects late success from a transport ignoring abort without reaching persistence", async () => {
  let finish!: (value: string) => void;
  let persisted = false;
  let requestSignal: AbortSignal | undefined;
  const pending = runModelRequest((signal) => {
    requestSignal = signal;
    return new Promise<string>((resolve) => { finish = resolve; });
  }, { timeoutMs: 20 }).then(() => { persisted = true; });
  await assert.rejects(pending, { name: "TimeoutError" });
  finish("late result");
  await nextTurn();
  assert.equal(requestSignal?.aborted, true);
  assert.equal(persisted, false);
});

it("cleans parent listeners on success and refuses success after a synchronous deadline overrun", async () => {
  const controller = new AbortController();
  assert.equal(await runModelRequest(async () => "ok", { signal: controller.signal }), "ok");
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  await assert.rejects(runModelRequest(async () => {
    const until = performance.now() + 15;
    while (performance.now() < until) { /* Simulate synchronous decoding. */ }
    return "too late";
  }, { timeoutMs: 5 }), { name: "TimeoutError" });
});
