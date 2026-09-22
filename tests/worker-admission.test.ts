import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it, type TestContext } from "node:test";
import Database from "better-sqlite3";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-worker-admission-"));
process.env.TISTORY_DATA_DIR = tmpDir;
const statusPath = path.join(tmpDir, "runtime", "worker-status.json");
const lockPath = path.join(tmpDir, "runtime", "worker-lock.sqlite");
let admission: typeof import("../src/lib/runtime-worker-lock");
let runtime: typeof import("../src/lib/runtime-status");

before(async () => {
  admission = await import("../src/lib/runtime-worker-lock");
  runtime = await import("../src/lib/runtime-status");
});
beforeEach(() => {
  fs.rmSync(path.join(tmpDir, "runtime"), { recursive: true, force: true });
});
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function worker(t: TestContext, owner: string, legacy = false) {
  const child = spawn(process.execPath, [
    "--import", "./scripts/test-network-guard.mjs", "--import", "tsx", "--input-type=module", "-e", `
      import { startWorkerRuntime } from './src/lib/runtime-worker-lock.ts';
      import { startWorkerHeartbeat } from './src/lib/runtime-status.ts';
      let stop;
      try {
        stop = ${legacy ? "startWorkerHeartbeat" : "startWorkerRuntime"}(${JSON.stringify(owner)});
      } catch (error) {
        process.send({ event: 'refused', message: error.message });
        process.disconnect();
        process.exitCode = 1;
      }
      if (stop) {
        // Stand-ins for scheduler/claim startup, reachable only after admission.
        process.send({ event: 'admitted', started: ['scheduler', 'claims'] });
        process.on('message', () => {
          stop();
          process.disconnect();
        });
      }
    `,
  ], { env: process.env, stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let stderr = "";
  child.stderr!.on("data", (data) => { stderr += String(data); });
  const closed = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  });
  const ready = Promise.race([
    once(child, "message", { signal: AbortSignal.timeout(10_000) }).then(([message]) => message as {
      event: string; message?: string; started?: string[];
    }),
    closed.then(() => { throw new Error(`Worker exited before admission: ${stderr}`); }),
  ]);
  return {
    child,
    ready,
    closed,
    async stop() {
      child.send("stop");
      await closed;
      assert.equal(child.exitCode, 0, stderr);
    },
    async crash() {
      child.kill("SIGKILL");
      await closed;
      assert.equal(child.signalCode, "SIGKILL", stderr);
    },
  };
}

describe("single runtime worker admission", { timeout: 15_000 }, () => {
  it("admits exactly one of two racing processes before synthetic scheduler/claims", async (t) => {
    const workers = [worker(t, "racer-a"), worker(t, "racer-b")];
    const results = await Promise.all(workers.map((actor) => actor.ready));
    assert.deepEqual(results.map((result) => result.event).sort(), ["admitted", "refused"]);
    const winner = results.findIndex((result) => result.event === "admitted");
    assert.deepEqual(results[winner].started, ["scheduler", "claims"]);
    assert.equal(results[1 - winner].started, undefined);
    assert.match(results[1 - winner].message!, /another worker holds the runtime lock/);
    assert.equal(runtime.readWorkerRuntimeStatus().pid, workers[winner].child.pid);
    await workers[winner].stop();
  });

  it("refuses a second process without changing heartbeat or releasing the owner's lock", async (t) => {
    const first = worker(t, "owner");
    assert.equal((await first.ready).event, "admitted");
    const original = fs.readFileSync(statusPath, "utf8");
    const inode = fs.statSync(lockPath).ino;
    for (const owner of ["contender-a", "contender-b"]) {
      const contender = worker(t, owner);
      assert.equal((await contender.ready).event, "refused");
      await contender.closed;
      assert.equal(fs.readFileSync(statusPath, "utf8"), original);
      assert.equal(fs.statSync(lockPath).ino, inode);
    }
    await first.stop();
    assert.equal(runtime.readWorkerRuntimeStatus().status, "stopped");
    const successor = worker(t, "successor");
    assert.equal((await successor.ready).event, "admitted");
    assert.equal(fs.statSync(lockPath).ino, inode);
    await successor.stop();
  });

  it("keeps admission exclusive even if the heartbeat disappears", async (t) => {
    const first = worker(t, "owner");
    assert.equal((await first.ready).event, "admitted");
    fs.unlinkSync(statusPath);
    const contender = worker(t, "contender");
    assert.equal((await contender.ready).event, "refused");
    assert.equal(fs.existsSync(statusPath), false);
    await first.stop();
  });

  it("releases on SIGKILL and replaces the dead owner's still-fresh heartbeat immediately", async (t) => {
    const first = worker(t, "crashed");
    assert.equal((await first.ready).event, "admitted");
    const inode = fs.statSync(lockPath).ino;
    await first.crash();
    assert.equal(runtime.readWorkerRuntimeStatus().status, "running");
    const successor = worker(t, "recovered");
    assert.equal((await successor.ready).event, "admitted");
    assert.equal(runtime.readWorkerRuntimeStatus().owner, "recovered");
    assert.equal(fs.statSync(lockPath).ino, inode);
    await successor.stop();
  });

  for (const stale of [false, true]) {
    it(`preserves a ${stale ? "stale" : "fresh"} legacy heartbeat while its process is alive`, async (t) => {
      const legacy = worker(t, "legacy", true);
      assert.equal((await legacy.ready).event, "admitted");
      if (stale) {
        const state = JSON.parse(fs.readFileSync(statusPath, "utf8"));
        state.heartbeatAt = new Date(Date.now() - 120_000).toISOString();
        fs.writeFileSync(statusPath, JSON.stringify(state));
      }
      const original = fs.readFileSync(statusPath, "utf8");
      const contender = worker(t, "new-worker");
      const result = await contender.ready;
      assert.equal(result.event, "refused");
      assert.match(result.message!, /existing heartbeat owner legacy/);
      assert.equal(fs.readFileSync(statusPath, "utf8"), original);
      await legacy.crash();
      const successor = worker(t, "after-legacy");
      assert.equal((await successor.ready).event, "admitted");
      await successor.stop();
    });
  }

  it("never opens or locks the primary database", (t) => {
    const primaryPath = path.join(tmpDir, "studio.db");
    assert.equal(fs.existsSync(primaryPath), false);
    const stop = admission.startWorkerRuntime("owner");
    t.after(stop);
    assert.equal(fs.existsSync(primaryPath), false);
    const primary = new Database(primaryPath, { timeout: 0 });
    try {
      primary.exec("BEGIN IMMEDIATE; CREATE TABLE admission_probe (id INTEGER); ROLLBACK;");
    } finally {
      primary.close();
    }
  });

  it("releases a refused admission and allows a gracefully stopped legacy owner", (t) => {
    const stopLegacy = runtime.startWorkerHeartbeat("legacy-in-process");
    t.after(stopLegacy);
    assert.throws(() => admission.startWorkerRuntime("refused"), /existing heartbeat owner/);
    assert.equal(runtime.readWorkerRuntimeStatus().owner, "legacy-in-process");
    stopLegacy();
    const stop = admission.startWorkerRuntime("after-legacy-stop");
    t.after(stop);
    assert.equal(runtime.readWorkerRuntimeStatus().owner, "after-legacy-stop");
  });

  it("fails closed when the legacy PID cannot be probed", (t) => {
    const stopLegacy = runtime.startWorkerHeartbeat("legacy-unprobeable");
    t.after(stopLegacy);
    t.mock.method(process, "kill", () => {
      throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    });
    const original = fs.readFileSync(statusPath, "utf8");
    assert.throws(() => admission.startWorkerRuntime("refused"), /existing heartbeat owner/);
    assert.equal(fs.readFileSync(statusPath, "utf8"), original);
  });

  it("makes old owner cleanup idempotent without stopping or unlocking its successor", (t) => {
    const firstStop = admission.startWorkerRuntime("first");
    t.after(firstStop);
    firstStop();
    const secondStop = admission.startWorkerRuntime("second");
    t.after(secondStop);
    const current = fs.readFileSync(statusPath, "utf8");
    firstStop();
    assert.equal(fs.readFileSync(statusPath, "utf8"), current);
    assert.throws(() => admission.startWorkerRuntime("third"), /runtime lock/);
    assert.equal(fs.readFileSync(statusPath, "utf8"), current);
  });

  it("releases admission if the initial heartbeat write throws", (t) => {
    fs.mkdirSync(statusPath, { recursive: true });
    assert.throws(() => admission.startWorkerRuntime("failed"), /EISDIR|EPERM/);
    fs.rmdirSync(statusPath);
    const stop = admission.startWorkerRuntime("retry");
    t.after(stop);
    assert.equal(runtime.readWorkerRuntimeStatus().owner, "retry");
  });

  it("releases admission even if the final heartbeat write throws", (t) => {
    const stop = admission.startWorkerRuntime("failed-stop");
    t.after(stop);
    fs.unlinkSync(statusPath);
    fs.mkdirSync(statusPath);
    assert.throws(stop, /EISDIR|EPERM/);
    fs.rmdirSync(statusPath);
    const successorStop = admission.startWorkerRuntime("retry");
    t.after(successorStop);
    stop();
    assert.equal(runtime.readWorkerRuntimeStatus().owner, "retry");
  });
});
