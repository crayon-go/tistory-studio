import assert from "node:assert/strict";
import { once } from "node:events";
import { describe, it } from "node:test";
import { resolveStudioPort, startSupervisor } from "../scripts/studio.mjs";

const idleChild = "setInterval(() => {}, 1000)";

describe("studio supervisor", () => {
  it("validates a project-specific port without touching other processes", () => {
    assert.equal(resolveStudioPort(undefined), 3100);
    assert.equal(resolveStudioPort("43100"), 43100);
    assert.throws(() => resolveStudioPort("abc"), /STUDIO_PORT/);
    assert.throws(() => resolveStudioPort(70000), /STUDIO_PORT/);
  });

  it("starts configured children and terminates their process groups", async () => {
    const supervisor = startSupervisor({
      specs: [
        { name: "web", command: process.execPath, args: ["-e", idleChild] },
        { name: "worker", command: process.execPath, args: ["-e", idleChild] },
      ],
      stdio: "ignore",
      timeoutMs: 1_000,
      installSignalHandlers: false,
    });
    await Promise.all(supervisor.children.map(({ process: child }) => child.pid ? Promise.resolve() : once(child, "spawn")));
    assert.equal(supervisor.children.every(({ process: child }) => typeof child.pid === "number"), true);

    const result = await supervisor.shutdown("SIGTERM");
    assert.equal(result.code, 0);
    assert.equal(Object.keys(result.exits).length, 2);
    for (const { process: child } of supervisor.children) {
      assert.throws(() => process.kill(child.pid!, 0));
    }
  });

  it("uses SIGKILL after the graceful timeout", async () => {
    const ignoresTerm = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.send('ready')";
    const supervisor = startSupervisor({
      specs: [{ name: "stubborn", command: process.execPath, args: ["-e", ignoresTerm] }],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      timeoutMs: 50,
      installSignalHandlers: false,
    });
    const child = supervisor.children[0].process;
    await once(child, "message", { signal: AbortSignal.timeout(10_000) });

    const started = Date.now();
    const result = await supervisor.shutdown("SIGTERM");
    assert.ok(Date.now() - started < 2_000);
    assert.equal(result.exits.stubborn.signal, "SIGKILL");
    assert.throws(() => process.kill(child.pid!, 0));
  });

  it("supports immediate escalation during graceful shutdown", async () => {
    const ignoresTerm = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.send('ready')";
    const supervisor = startSupervisor({
      specs: [{ name: "stubborn", command: process.execPath, args: ["-e", ignoresTerm] }],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      timeoutMs: 10_000,
      installSignalHandlers: false,
    });
    const child = supervisor.children[0].process;
    await once(child, "message", { signal: AbortSignal.timeout(10_000) });

    const graceful = supervisor.shutdown("SIGTERM");
    const started = Date.now();
    supervisor.forceShutdown();
    const result = await graceful;
    assert.ok(Date.now() - started < 2_000);
    assert.equal(result.exits.stubborn.signal, "SIGKILL");
  });

  it("stops siblings and reports failure when one child exits unexpectedly", async () => {
    const supervisor = startSupervisor({
      specs: [
        { name: "failed", command: process.execPath, args: ["-e", "process.exit(7)"] },
        { name: "sibling", command: process.execPath, args: ["-e", idleChild] },
      ],
      stdio: "ignore",
      timeoutMs: 1_000,
      installSignalHandlers: false,
    });
    const result = await supervisor.done;
    assert.equal(result.code, 7);
    assert.equal(result.exits.failed.unexpected, true);
    assert.equal(Object.keys(result.exits).length, 2);
  });
});
