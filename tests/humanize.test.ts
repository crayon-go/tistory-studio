import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  humanizeDraftBody,
  humanizePreservationViolations,
  parseHumanizeSelfCheck,
} from "../src/lib/humanize";
import { anthropic } from "../src/lib/anthropic";

describe("humanize deterministic guards", () => {
  it("parses only an exact true self-check", () => {
    assert.deepEqual(
      parseHumanizeSelfCheck("<pass>true</pass><notes>통과</notes>"),
      { pass: true, notes: "통과" }
    );
    assert.equal(parseHumanizeSelfCheck("<pass>not true</pass><notes>실패</notes>").pass, false);
    assert.equal(parseHumanizeSelfCheck("<notes>태그 누락</notes>").pass, false);
    assert.equal(parseHumanizeSelfCheck("<pass>true</pass><notes>unfinished").pass, false);
    assert.equal(parseHumanizeSelfCheck("<pass>true</pass><pass>false</pass><notes>conflict</notes>").pass, false);
  });

  it("allows prose-only changes while preserving protected structures", () => {
    const before = [
      "## 설치",
      "원래 문장입니다.",
      "",
      "| 항목 | 값 |",
      "|---|---|",
      "| 가격 | 20달러 |",
      "",
      "[공식 문서](https://example.test/docs)",
      "",
      "```bash",
      "npm install tool@2.1.0",
      "```",
    ].join("\n");
    const after = before.replace("원래 문장입니다.", "문장을 자연스럽게 다듬었습니다.");
    assert.deepEqual(humanizePreservationViolations(before, after), []);
  });

  it("detects numbers, links, headings, code fences, and table mutations", () => {
    const before = "## 설치\n\n가격은 20달러입니다.\n\n| 값 | 20 |\n|---|---|\n\n[문서](https://a.test)\n\n```bash\nnode 20\n```";
    const variants = [
      before.replace("20달러", "25달러"),
      before.replace("https://a.test", "https://b.test"),
      before.replace("## 설치", "## 실행"),
      before.replace("node 20", "node 22"),
      before.replace("| 값 | 20 |", "| 값 | 25 |"),
    ];
    for (const variant of variants) {
      assert.ok(humanizePreservationViolations(before, variant).length > 0);
    }
  });

  it("detects mutations after shorter fence-like lines and inside tilde fences", () => {
    for (const marker of ["~~~", "````", "~~~~~"]) {
      const before = `${marker}text\nkeep\n\`\`\`\nprotected prose\n${marker}  `;
      for (const after of [before.replace("protected prose", "changed prose"), before.trimEnd()]) {
        assert.ok(humanizePreservationViolations(before, after).includes("코드 펜스 변경"));
      }
    }
  });

  it("uses all text blocks and rejects truncated rewrite and self-check responses", async (t) => {
    const client = anthropic();
    const body = "Original prose.\n\n~~~html\n</body>\n~~~\n\nAfter.";
    let rewriteStop: string | null = "end_turn";
    let checkStop: string | null = "end_turn";
    const usage = { input_tokens: 1, output_tokens: 1 };
    t.mock.method(client.messages, "stream", () => ({ finalMessage: async () => ({
      stop_reason: rewriteStop, usage,
      content: [{ type: "text", text: "<bo" }, { type: "text", text: `dy>${body}</body>` }],
    }) }));
    const check = t.mock.method(client.messages, "create", async () => ({
      stop_reason: checkStop, usage,
      content: [{ type: "text", text: "<pass>tr" }, { type: "text", text: "ue</pass><notes>OK</notes>" }],
    }));
    const result = await humanizeDraftBody({ bodyMd: body });
    assert.equal(result.selfCheckPassed, true);
    assert.equal(result.body_md, body);
    checkStop = "max_tokens";
    await assert.rejects(humanizeDraftBody({ bodyMd: body }), /max_tokens/);
    rewriteStop = "max_tokens";
    const checks = check.mock.callCount();
    await assert.rejects(humanizeDraftBody({ bodyMd: body }), /max_tokens/);
    assert.equal(check.mock.callCount(), checks);
    for (const stop of ["refusal", "tool_use", "pause_turn", null]) {
      rewriteStop = "end_turn";
      checkStop = stop;
      await assert.rejects(humanizeDraftBody({ bodyMd: body }), /Incomplete model response/);
      rewriteStop = stop;
      await assert.rejects(humanizeDraftBody({ bodyMd: body }), /Incomplete model response/);
    }
  });

  for (const stage of ["rewrite", "self-check"]) {
    it(`keeps ${stage} response parsing inside the deadline`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const body = "Original prose.";
      const usage = { input_tokens: 1, output_tokens: 1 };
      const message = (text: string, expire: boolean) => ({
        stop_reason: "end_turn", usage,
        get content() {
          if (expire) t.mock.timers.tick(600_000);
          return [{ type: "text", text }];
        },
      });
      t.mock.method(anthropic().messages, "stream", () => ({
        finalMessage: async () => message(`<body>${body}</body>`, stage === "rewrite"),
      }));
      t.mock.method(anthropic().messages, "create", async () => message("<pass>true</pass><notes>OK</notes>", true));
      await assert.rejects(humanizeDraftBody({ bodyMd: body }), { name: "TimeoutError" });
    });

    for (const interruption of ["deadline", "cancel"]) {
      it(`rejects ${stage} ${interruption}, ignoring late completion and progress`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const parent = new AbortController();
        const body = "Original prose.";
        const usage = { input_tokens: 1, output_tokens: 1 };
        const rewrite = { stop_reason: "end_turn", usage, content: [{ type: "text", text: `<body>${body}</body>` }] };
        const checked = { ...rewrite, content: [{ type: "text", text: "<pass>true</pass><notes>OK</notes>" }] };
        let finish!: (message: typeof rewrite) => void;
        const stalled = new Promise<typeof rewrite>((resolve) => { finish = resolve; });
        let started!: () => void;
        const ready = new Promise<void>((resolve) => { started = resolve; });
        let requestSignal!: AbortSignal;
        let emit: (text: string) => void = () => {};
        let progress = 0;
        let returned = false;
        t.mock.method(anthropic().messages, "stream", (_params: unknown, options: { signal: AbortSignal; maxRetries: number }) => {
          assert.equal(options.maxRetries, 0);
          assert.notEqual(options.signal, parent.signal);
          if (stage === "rewrite") { requestSignal = options.signal; started(); }
          return {
            on: (_event: string, callback: typeof emit) => { emit = callback; },
            finalMessage: () => stage === "rewrite" ? stalled : Promise.resolve(rewrite),
          };
        });
        const check = t.mock.method(anthropic().messages, "create", (_params: unknown, options: { signal: AbortSignal; maxRetries: number }) => {
          assert.equal(options.maxRetries, 0);
          assert.notEqual(options.signal, parent.signal);
          requestSignal = options.signal;
          started();
          return stalled;
        });
        const pending = humanizeDraftBody({ bodyMd: body, signal: parent.signal, onProgress: () => { progress++; } })
          .then(() => { returned = true; });
        const rejected = assert.rejects(pending, { name: interruption === "deadline" ? "TimeoutError" : "AbortError" });
        await ready;
        if (interruption === "deadline") t.mock.timers.tick(600_000);
        else parent.abort();
        await rejected;
        assert.equal(requestSignal.aborted, true);
        finish(stage === "rewrite" ? rewrite : checked);
        emit("late text");
        await nextTurn();
        assert.equal(returned, false);
        assert.equal(progress, 0);
        assert.equal(check.mock.callCount(), stage === "rewrite" ? 0 : 1);
      });
    }
  }
});
