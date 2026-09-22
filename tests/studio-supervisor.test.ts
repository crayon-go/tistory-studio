import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, it } from "node:test";
import { processGroupAlive, resolveShutdownTimeout, resolveStudioPort, startSupervisor } from "../scripts/studio.mjs";

const idleChild = "setInterval(() => {}, 1000)";

describe("studio supervisor", () => {
  it("only confirms group absence on ESRCH and preserves unexpected probe errors", (t) => {
    const error = Object.assign(new Error("probe failure"), { code: "EPERM" });
    t.mock.method(process, "kill", (pid: number, signal: number) => {
      assert.equal(pid, process.platform === "win32" ? 900107 : -900107);
      assert.equal(signal, 0);
      throw error;
    });
    assert.equal(processGroupAlive(900107), true);
    error.code = "ESRCH";
    assert.equal(processGroupAlive(900107), false);
    error.code = "EINVAL";
    assert.throws(() => processGroupAlive(900107), (received) => received === error);
  });

  it("probes a test-owned group through native SIGKILL and reaping", { skip: process.platform === "win32", timeout: 15_000 }, async (t) => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000); process.send('ready')"], {
      detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
    });
    await once(child, "message", { signal: AbortSignal.timeout(10_000) });
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    const probeResults = new Set<string>();
    // Delay this parent's reap briefly to expose the kernel's exit transition.
    const until = performance.now() + 25;
    while (performance.now() < until) {
      try {
        process.kill(-child.pid!, 0);
        probeResults.add("present");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        assert.ok(code === "EPERM" || code === "ESRCH", String(code));
        probeResults.add(code);
      }
      assert.doesNotThrow(() => processGroupAlive(child.pid));
    }
    await exited;
    assert.equal(processGroupAlive(child.pid), false);
    t.diagnostic(`Native signal-0 results during reaping: ${[...probeResults].join(", ")}`);
  });

  it("validates a project-specific port without touching other processes", () => {
    assert.equal(resolveStudioPort(undefined), 3100);
    assert.equal(resolveStudioPort("43100"), 43100);
    assert.throws(() => resolveStudioPort("abc"), /STUDIO_PORT/);
    assert.throws(() => resolveStudioPort(70000), /STUDIO_PORT/);
    assert.equal(resolveShutdownTimeout(undefined), 30_000);
    assert.equal(resolveShutdownTimeout("500"), 500);
    for (const value of [0, -1, "oops", Infinity]) assert.throws(() => resolveShutdownTimeout(value), /STUDIO_SHUTDOWN_TIMEOUT_MS/);
  });

  it("starts configured children and terminates their process groups", async (t) => {
    const supervisor = startSupervisor({
      loadEnv: false,
      specs: [
        { name: "web", command: process.execPath, args: ["-e", idleChild] },
        { name: "worker", command: process.execPath, args: ["-e", idleChild] },
      ],
      stdio: "ignore",
      timeoutMs: 1_000,
      installSignalHandlers: false,
    });
    t.after(() => supervisor.forceShutdown());
    await Promise.all(supervisor.children.map(({ process: child }) => child.pid ? Promise.resolve() : once(child, "spawn")));
    assert.equal(supervisor.children.every(({ process: child }) => typeof child.pid === "number"), true);

    const result = await supervisor.shutdown("SIGTERM");
    assert.equal(result.code, 0);
    assert.equal(Object.keys(result.exits).length, 2);
    for (const { process: child } of supervisor.children) {
      assert.throws(() => process.kill(child.pid!, 0));
    }
  });

  it("uses SIGKILL after the graceful timeout", async (t) => {
    const ignoresTerm = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.send('ready')";
    const supervisor = startSupervisor({
      loadEnv: false,
      specs: [{ name: "stubborn", command: process.execPath, args: ["-e", ignoresTerm] }],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      timeoutMs: 50,
      installSignalHandlers: false,
    });
    t.after(() => supervisor.forceShutdown());
    const child = supervisor.children[0].process;
    await once(child, "message", { signal: AbortSignal.timeout(10_000) });

    const started = Date.now();
    const result = await supervisor.shutdown("SIGTERM");
    assert.ok(Date.now() - started < 2_000);
    assert.equal(result.exits.stubborn.signal, "SIGKILL");
    assert.throws(() => process.kill(child.pid!, 0));
  });

  it("supports immediate escalation during graceful shutdown", async (t) => {
    const ignoresTerm = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.send('ready')";
    const supervisor = startSupervisor({
      loadEnv: false,
      specs: [{ name: "stubborn", command: process.execPath, args: ["-e", ignoresTerm] }],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      timeoutMs: 10_000,
      installSignalHandlers: false,
    });
    t.after(() => supervisor.forceShutdown());
    const child = supervisor.children[0].process;
    await once(child, "message", { signal: AbortSignal.timeout(10_000) });

    const graceful = supervisor.shutdown("SIGTERM");
    const started = Date.now();
    supervisor.forceShutdown();
    const result = await graceful;
    assert.ok(Date.now() - started < 2_000);
    assert.equal(result.exits.stubborn.signal, "SIGKILL");
  });

  it("stops siblings and reports failure when one child exits unexpectedly", async (t) => {
    const supervisor = startSupervisor({
      loadEnv: false,
      specs: [
        { name: "failed", command: process.execPath, args: ["-e", "process.exit(7)"] },
        { name: "sibling", command: process.execPath, args: ["-e", idleChild] },
      ],
      stdio: "ignore",
      timeoutMs: 1_000,
      installSignalHandlers: false,
    });
    t.after(() => supervisor.forceShutdown());
    const result = await supervisor.done;
    assert.equal(result.code, 7);
    assert.equal(result.exits.failed.unexpected, true);
    assert.equal(Object.keys(result.exits).length, 2);
  });

  for (const mode of ["timeout", "force", "unexpected"]) {
    it(`kills surviving descendants after wrapper exit (${mode})`, { skip: process.platform === "win32", timeout: 15_000 }, async (t) => {
      const grandchild = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.send('ready')";
      const wrapper = `
        const { spawn } = require('node:child_process');
        const child = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        child.once('message', () => process.send(child.pid));
        process.on('message', () => process.exit(7));
        process.on('SIGTERM', () => process.exit(0));
      `;
      const supervisor = startSupervisor({
        loadEnv: false, installSignalHandlers: false,
        specs: [{ name: "wrapper", command: process.execPath, args: ["-e", wrapper] }],
        stdio: ["ignore", "ignore", "ignore", "ipc"], timeoutMs: mode === "force" ? 10_000 : 150,
      });
      t.after(() => supervisor.forceShutdown());
      const child = supervisor.children[0].process;
      const [descendantPid] = await once(child, "message", { signal: AbortSignal.timeout(10_000) });
      const wrapperExit = once(child, "exit");
      let resolved = false;
      void supervisor.done.then(() => { resolved = true; });
      if (mode === "unexpected") child.send("exit");
      else void supervisor.shutdown();
      await wrapperExit;
      assert.equal(resolved, false);
      assert.equal(processGroupAlive(child.pid), true);
      if (mode === "force") supervisor.forceShutdown();
      const result = await supervisor.done;
      assert.equal(result.code, mode === "unexpected" ? 7 : 0);
      assert.equal(processGroupAlive(child.pid), false);
      assert.throws(() => process.kill(descendantPid, 0));
    });
  }
});
