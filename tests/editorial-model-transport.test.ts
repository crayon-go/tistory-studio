import assert from "node:assert/strict";
import { before, it } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { anthropic } from "../src/lib/anthropic";
import { CONTENT_POLICY_VERSION } from "../src/lib/content-policy";
import { defaultEditorialReviewDependencies, parseEditorialPatches, runEditorialReview } from "../src/lib/editorial-review";
import { parseEditorialEvaluation } from "../src/lib/editorial-policy";

before(() => {
  process.env.AWS_BEARER_TOKEN_BEDROCK = "offline-test-only";
  process.env.BEDROCK_REGION = "us-east-1";
});

const scores = { taskCompletion: 4, factualDiscipline: 4, titleAlignment: 4, nonDeveloperFit: 4, naturalness: 4, structure: 4 };
const evaluation = `<evaluation>${JSON.stringify({ scores, findings: [], verdict: "PASS", confidence: 0.9 })}</evaluation>`;
const patches = '<patches>[{"operation":"replace_title","replacement":"Revised title"}]</patches>';
const context = {
  intendedReader: "Reader", searchIntent: "Intent",
  collectionErrors: ["Official source timed out", "Policy page returned 403"],
  evidenceBundle: { policyVersion: CONTENT_POLICY_VERSION, collectedAt: "2026-09-23", entries: [] },
  deterministicAudit: { policyVersion: CONTENT_POLICY_VERSION, strict: true, findings: [], qualityState: "PASSED" as const, auditedAt: "2026-09-23" },
};

function call(method: "evaluate" | "repair", signal?: AbortSignal) {
  const input = { content: { title: "Title", metaDescription: "Meta", bodyMd: "Body" }, context, signal };
  return method === "evaluate"
    ? defaultEditorialReviewDependencies.evaluate({ ...input, modelId: "offline-reviewer", independenceMode: "same_model_fresh_context", sequence: 1 })
    : defaultEditorialReviewDependencies.repair({ ...input, evaluation: parseEditorialEvaluation(evaluation) });
}

for (const method of ["evaluate", "repair"] as const) {
  const text = method === "evaluate" ? evaluation : patches;
  it(`${method} awaits and validates completion inside the wrapper and forwards collection errors`, async (t) => {
    let stopReason: string | null = "end_turn";
    let output = text;
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    t.mock.method(anthropic().messages, "create", async (
      params: { messages: { content: string }[] }, options: { signal: AbortSignal; maxRetries: number }
    ) => {
      requestSignal = options.signal;
      assert.notEqual(requestSignal, controller.signal);
      assert.equal(requestSignal.aborted, false);
      assert.equal(options.maxRetries, 0);
      assert.ok(params.messages[0].content.includes(JSON.stringify(context.collectionErrors)));
      return { model: "claude-sonnet-5-5", stop_reason: stopReason, content: [{ type: "text", text: output }] };
    });
    assert.deepEqual(await call(method, controller.signal), method === "evaluate"
      ? { evaluation: parseEditorialEvaluation(evaluation), servedModelId: "claude-sonnet-5-5" }
      : { patches: parseEditorialPatches(patches), reasons: [] });
    assert.equal(requestSignal?.aborted, true);
    for (stopReason of ["max_tokens", "pause_turn", "refusal", "tool_use", null]) {
      await assert.rejects(call(method, controller.signal), /Incomplete/);
      assert.equal(requestSignal?.aborted, true);
    }
    stopReason = "end_turn";
    output = "  ";
    await assert.rejects(call(method, controller.signal), /missing text/);
    output = "missing application envelope";
    await assert.rejects(call(method, controller.signal), /missing <evaluation>|missing <patches>/);
    output = method === "evaluate" ? "<evaluation>{}</evaluation>" : "<patches>[{}]</patches>";
    await assert.rejects(call(method, controller.signal));
  });

  it(`${method} does not retry ambiguous transport failures`, async (t) => {
    let calls = 0;
    const failure = new Error("Response body disconnected");
    t.mock.method(anthropic().messages, "create", async () => { calls++; throw failure; });
    await assert.rejects(call(method), (error) => error === failure);
    assert.equal(calls, 1);
  });

  it(`${method} cancels a stalled response and discards late transport success`, async (t) => {
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    let finish!: (value: unknown) => void;
    t.mock.method(anthropic().messages, "create", (_params: unknown, options: { signal: AbortSignal }) => {
      requestSignal = options.signal;
      return new Promise((resolve) => { finish = resolve; });
    });
    let succeeded = false;
    const pending = call(method, controller.signal).then(() => { succeeded = true; });
    const rejected = assert.rejects(pending, { name: "AbortError" });
    controller.abort();
    await rejected;
    assert.equal(requestSignal?.aborted, true);
    finish({ stop_reason: "end_turn", content: [{ type: "text", text }] });
    await nextTurn();
    assert.equal(succeeded, false);
  });

  it(`${method} deadlines cover a stalled awaited response`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let requestSignal: AbortSignal | undefined;
    t.mock.method(anthropic().messages, "create", (_params: unknown, options: { signal: AbortSignal }) => {
      requestSignal = options.signal;
      return new Promise(() => {});
    });
    const rejected = assert.rejects(call(method), { name: "TimeoutError" });
    t.mock.timers.runAll();
    await rejected;
    assert.equal(requestSignal?.aborted, true);
  });

  it(`${method} includes application JSON validation in its deadline`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let requestSignal: AbortSignal | undefined;
    let requests = 0;
    let validations = 0;
    t.mock.method(anthropic().messages, "create", async (_params: unknown, options: { signal: AbortSignal }) => {
      requestSignal = options.signal;
      requests++;
      return { stop_reason: "end_turn", content: [{ type: "text", text }] };
    });
    const parse = JSON.parse;
    const payload = text.slice(text.indexOf(">") + 1, text.lastIndexOf("<"));
    t.mock.method(JSON, "parse", (value: string) => {
      if (value === payload) {
        validations++;
        assert.equal(requestSignal?.aborted, false, "validation must precede request cleanup");
        t.mock.timers.runAll();
      }
      return parse(value);
    });
    await assert.rejects(call(method), { name: "TimeoutError" });
    assert.equal(validations, 1);
    assert.equal(requests, 1);
    assert.equal(requestSignal?.aborted, true);
  });
}

it("reuses provider-parsed results and preserves mixed-patch rejection reasons", async (t) => {
  const initial = JSON.stringify({ scores, findings: [], verdict: "REPAIRABLE", confidence: 0.9 });
  const mixed = JSON.stringify([
    { operation: "unknown_patch" },
    { operation: "replace_text", target: "선택 기준을 확인합니다.", replacement: "상황에 맞는 선택 기준을 확인합니다." },
  ]);
  const final = JSON.stringify({ scores, findings: [], verdict: "PASS", confidence: 0.9 });
  const outputs = [`<evaluation>${initial}</evaluation>`, `<patches>${mixed}</patches>`, `<evaluation>${final}</evaluation>`];
  let requests = 0;
  t.mock.method(anthropic().messages, "create", async () => ({
    stop_reason: "end_turn", content: [{ type: "text", text: outputs[requests++] }],
  }));
  const counts = new Map<string, number>();
  const parse = JSON.parse;
  t.mock.method(JSON, "parse", (value: string) => {
    counts.set(value, (counts.get(value) ?? 0) + 1);
    return parse(value);
  });
  const result = await runEditorialReview({
    content: { title: "도구 선택 기준 안내", metaDescription: "도구 선택 전에 확인할 기준과 실행 순서를 비개발자도 이해할 수 있게 설명합니다.", bodyMd: "선택 기준을 확인합니다." },
    context,
  });
  assert.equal(result.final.verdict, "PASS");
  assert.equal(result.repair?.outcome, "applied");
  assert.equal(result.repair.patches.length, 1);
  assert.equal(result.repair.reasons.length, 1);
  assert.match(result.repair.reasons[0], /patch 1 형식 거부/);
  assert.match(result.content.bodyMd, /상황에 맞는 선택 기준/);
  assert.equal(requests, 3);
  for (const payload of [initial, mixed, final]) assert.equal(counts.get(payload), 1);
});
