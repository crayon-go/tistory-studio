import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseSSE, sseController } from "../src/lib/sse";

describe("SSE helpers", () => {
  it("makes close idempotent and rejects sends after close", () => {
    let closes = 0;
    let enqueues = 0;
    const helper = sseController({
      enqueue() { enqueues++; },
      close() { closes++; },
    } as unknown as ReadableStreamDefaultController<Uint8Array>);

    assert.equal(helper.send("ok", { value: 1 }), true);
    helper.close();
    helper.close();
    assert.equal(helper.send("late", {}), false);
    assert.equal(enqueues, 1);
    assert.equal(closes, 1);
  });

  it("parses valid events and skips invalid JSON", async () => {
    const bytes = new TextEncoder().encode(
      'event: first\ndata: {"ok":true}\n\nevent: bad\ndata: nope\n\n'
    );
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    const events = [];
    for await (const event of parseSSE(stream)) events.push(event);
    assert.deepEqual(events, [{ event: "first", data: { ok: true } }]);
  });
});
