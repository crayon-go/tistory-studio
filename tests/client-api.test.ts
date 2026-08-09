import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { poll } from "../src/lib/client-api";

describe("client polling", () => {
  it("never overlaps requests", async () => {
    const controller = new AbortController();
    let active = 0;
    let maxActive = 0;
    let calls = 0;

    await poll({
      signal: controller.signal,
      intervalMs: 1,
      request: async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active--;
        return ++calls;
      },
      onValue: () => {},
      shouldContinue: (value) => value < 3,
    });

    assert.equal(calls, 3);
    assert.equal(maxActive, 1);
  });

  it("aborts an in-flight request and stops without reporting an error", async () => {
    const controller = new AbortController();
    let errors = 0;
    let values = 0;

    const running = poll({
      signal: controller.signal,
      intervalMs: 1,
      request: (signal) => new Promise<number>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true }
        );
      }),
      onValue: () => {
        values++;
      },
      shouldContinue: () => true,
      onError: () => {
        errors++;
      },
    });

    controller.abort();
    await running;
    assert.equal(values, 0);
    assert.equal(errors, 0);
  });
});
