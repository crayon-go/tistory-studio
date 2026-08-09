import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createLogger, type LogLevel } from "../src/lib/logger";

describe("structured logger", () => {
  it("writes child context as one JSON line with stable core fields", () => {
    const lines: { level: LogLevel; line: string }[] = [];
    const log = createLogger(
      { service: "worker", owner: "host:123" },
      {
        now: () => new Date("2026-07-11T12:34:56.789Z"),
        sink: (level, line) => lines.push({ level, line }),
      }
    ).child({ jobId: 42, jobType: "publish.run" });

    log.info("job.started", { attempt: 2, level: "forged" });

    assert.equal(lines.length, 1);
    assert.equal(lines[0].level, "info");
    assert.deepEqual(JSON.parse(lines[0].line), {
      service: "worker",
      owner: "host:123",
      jobId: 42,
      jobType: "publish.run",
      attempt: 2,
      timestamp: "2026-07-11T12:34:56.789Z",
      level: "info",
      event: "job.started",
    });
  });

  it("serializes errors and omits sensitive fields", () => {
    const lines: string[] = [];
    const log = createLogger(
      { service: "worker", leaseToken: "hidden", payload: { secret: true } },
      { sink: (_level, line) => lines.push(line) }
    );

    log.error("job.failed", new TypeError("broken"), {
      jobId: 7,
      apiKey: "hidden",
      authorization: "hidden",
    });

    const record = JSON.parse(lines[0]) as Record<string, unknown>;
    assert.equal(record.jobId, 7);
    assert.equal("leaseToken" in record, false);
    assert.equal("payload" in record, false);
    assert.equal("apiKey" in record, false);
    assert.equal("authorization" in record, false);
    assert.deepEqual(
      { name: (record.error as { name: string }).name, message: (record.error as { message: string }).message },
      { name: "TypeError", message: "broken" }
    );
  });
});
