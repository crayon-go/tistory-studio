import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, it } from "node:test";
import { describePortHolder, processGroupAlive } from "../scripts/studio.mjs";
import { listStudioProcesses, stopStudioProcesses } from "../scripts/studio-stop.mjs";

describe("studio port holder detection", () => {
  it("identifies the pid holding the port and flags an orphan", () => {
    const exec = (file: string, args: string[]) => {
      if (file === "lsof") {
        assert.deepEqual(args, ["-nP", "-iTCP:3100", "-sTCP:LISTEN", "-Fpn"]);
        return "p73985\nn127.0.0.1:3100\n";
      }
      assert.equal(file, "ps");
      return " 1\n"; // ppid=1 → 터미널이 닫혀 Ctrl+C가 닿지 않는 고아
    };
    const holder = describePortHolder(3100, exec as never);
    assert.equal(holder?.pid, 73985);
    assert.equal(holder?.ppid, 1);
    assert.equal(holder?.orphan, true);
  });

  it("does not flag a supervised process as an orphan", () => {
    const exec = (file: string) => (file === "lsof" ? "p200\nn127.0.0.1:3100\n" : " 199\n");
    const holder = describePortHolder(3100, exec as never);
    assert.equal(holder?.orphan, false);
  });

  it("returns null when nothing listens on the port", () => {
    const exec = () => {
      // lsof는 매칭이 없으면 비정상 종료한다.
      throw new Error("exit 1");
    };
    assert.equal(describePortHolder(3100, exec as never), null);
  });
});

describe("studio process listing", () => {
  const cwd = "/Users/x/workspace/tistory";
  const ps = [
    `  100     1 node scripts/studio.mjs`,
    `  101   100 /bin/node ${cwd}/node_modules/next/dist/bin/next dev -H 127.0.0.1 -p 3100`,
    `  102   100 /bin/node ${cwd}/node_modules/tsx/dist/cli.mjs scripts/worker.ts`,
    `  103   102 /bin/node --require ${cwd}/node_modules/tsx/dist/preflight.cjs scripts/worker.ts`,
    // 다른 프로젝트 — 절대 건드리면 안 된다.
    `  200     1 /bin/node /Users/x/workspace/naver_blog/node_modules/.bin/next dev --port 3200`,
    `  201     1 /bin/node /Users/x/workspace/other/node_modules/tsx/dist/cli.mjs scripts/worker.ts`,
    `  300     1 /usr/bin/vim notes.txt`,
    // 이 경로를 '언급'만 하는 무관한 명령 — 문자열 포함 검사로는 오탐이 났다.
    `  400     1 /bin/zsh -c pgrep -fl "scripts/worker.ts|${cwd}/node_modules"`,
    `  401     1 /usr/bin/grep -rn scripts/studio.mjs ${cwd}/node_modules`,
  ].join("\n");
  const processCwds = new Map([
    [100, cwd], [101, cwd], [102, cwd], [103, cwd],
    [200, "/Users/x/workspace/naver_blog"], [201, "/Users/x/workspace/other"],
    [300, cwd], [400, cwd], [401, cwd],
  ]);
  const cwdMatches = (pid: number, directory: string) => processCwds.get(pid) === directory;

  it("selects only this project's studio processes", () => {
    const rows = listStudioProcesses(cwd, ps, cwdMatches);
    assert.deepEqual(rows.map((row) => row.pid).sort((a, b) => a - b), [100, 101, 102, 103]);
  });

  it("excludes other projects' next dev and workers", () => {
    const pids = listStudioProcesses(cwd, ps, cwdMatches).map((row) => row.pid);
    assert.equal(pids.includes(200), false);
    assert.equal(pids.includes(201), false);
    assert.equal(pids.includes(300), false);
  });

  it("does not match unrelated commands that merely mention the paths", () => {
    // 이 오탐을 방치하면 `npm run studio:stop`이 남의 셸·grep을 죽인다.
    const pids = listStudioProcesses(cwd, ps, cwdMatches).map((row) => row.pid);
    assert.equal(pids.includes(400), false);
    assert.equal(pids.includes(401), false);
  });

  it("requires the worker entrypoint, not just this repository's tsx runner", () => {
    const runner = `${cwd}/node_modules/tsx/dist/cli.mjs`;
    const commands = [
      `/bin/node ${runner} scripts/seed.ts`,
      `/bin/node ${runner} scripts/editor-smoke.ts`,
      `/bin/node ${runner} -e scripts/worker.ts`,
      `/bin/node ${runner} scripts/seed.ts scripts/worker.ts`,
      `/bin/node -e scripts/worker.ts ${runner}`,
      `/bin/node ${cwd}/node_modules-other/tsx/dist/cli.mjs scripts/worker.ts`,
      `/bin/node ${runner} scripts/worker.ts`,
      `/bin/node ${runner} ${cwd}/scripts/worker.ts`,
    ];
    const rows = listStudioProcesses(cwd, commands.map((command, i) => `${900000 + i} 1 ${command}`).join("\n"),
      (pid, directory) => (pid === 900005 ? "/other/project" : cwd) === directory);
    assert.deepEqual(rows.map((row) => row.pid), [900006, 900007]);
  });

  it("recognizes standalone workers with ordinary Node flags and verifies their cwd", () => {
    const commands = [
      "node --max-old-space-size=4096 --import tsx scripts/worker.ts",
      "node --inspect=9229 --import tsx scripts/worker.ts",
      "node --max-old-space-size 4096 --import tsx scripts/worker.ts",
      "node --max_old_space_size=4096 --import=tsx scripts/worker.ts",
      "node --inspect --trace-warnings --enable-source-maps --import tsx scripts/worker.ts",
      "node --inspect-brk=127.0.0.1:9229 --require tsx/cjs scripts/worker.ts",
      "node --inspect-port 9229 --title worker --import tsx scripts/worker.ts",
      "node --conditions development -r tsx/cjs -- scripts/worker.ts",
      "node --unhandled-rejections=strict --import tsx scripts/worker.ts",
      `node --max-old-space-size=4096 --import tsx ${cwd}/scripts/worker.ts`,
    ];
    for (const command of commands) {
      let checks = 0;
      const rows = listStudioProcesses(cwd, `900100 1 ${command}`, (pid, directory) => {
        checks++;
        assert.equal(pid, 900100);
        assert.equal(directory, cwd);
        return true;
      });
      assert.equal(rows.length, 1, command);
      assert.equal(checks, 1, command);
      assert.deepEqual(listStudioProcesses(cwd, `900100 1 ${command}`, () => false), [], command);
    }
  });

  it("recognizes flagged tsx wrappers and inline preloads without accepting unrelated scripts", () => {
    const runner = `${cwd}/node_modules/tsx/dist/cli.mjs`;
    const preload = `${cwd}/node_modules/tsx/dist/preflight.cjs`;
    for (const prefix of [
      `node --max-old-space-size=4096 ${runner}`,
      `node --inspect=9229 ${runner}`,
      `node --trace-warnings --require=${preload}`,
    ]) {
      assert.equal(listStudioProcesses(cwd, `900101 1 ${prefix} scripts/worker.ts`, () => true).length, 1, prefix);
      assert.deepEqual(listStudioProcesses(cwd, `900101 1 ${prefix} scripts/seed.ts scripts/worker.ts`, () => true), [], prefix);
    }
  });

  it("never treats option operands, eval text, or script arguments as worker entrypoints", () => {
    const runner = `${cwd}/node_modules/tsx/dist/cli.mjs`;
    const commands = [
      "node --import tsx --title scripts/worker.ts scripts/seed.ts",
      "node --import tsx --redirect-warnings scripts/worker.ts scripts/seed.ts",
      "node --import tsx --env-file scripts/worker.ts scripts/seed.ts",
      "node --import tsx --require scripts/worker.ts scripts/seed.ts",
      "node --import tsx --conditions scripts/worker.ts scripts/seed.ts",
      "node --import tsx --inspect-port scripts/worker.ts scripts/seed.ts",
      "node --import tsx --title=scripts/worker.ts scripts/seed.ts",
      "node --import tsx --title scripts/worker.ts",
      "node --import tsx --inspect 9229 scripts/worker.ts",
      "node --import tsx --unknown-option scripts/worker.ts",
      "node --import tsx --unknown-option=value scripts/worker.ts",
      "node --import tsx -e scripts/worker.ts",
      "node --import tsx --eval=scripts/worker.ts scripts/worker.ts",
      "node --import tsx --print scripts/worker.ts",
      "node --import tsx -p scripts/worker.ts",
      "node --import tsx --check scripts/worker.ts",
      "node --import tsx --test scripts/worker.ts",
      "node --run scripts/worker.ts",
      `node --inspect=9229 ${runner} --eval scripts/worker.ts`,
      `node --inspect=9229 ${runner} scripts/editor-smoke.ts scripts/worker.ts`,
      "node --max-old-space-size=4096 --import tsx scripts/seed.ts scripts/worker.ts",
      "node --import tsx -- --inspect=9229 scripts/worker.ts",
      `sh -c node --inspect=9229 ${runner} scripts/worker.ts`,
    ];
    for (const command of commands) {
      assert.deepEqual(listStudioProcesses(cwd, `900102 1 ${command}`, () => true), [], command);
    }
    // Non-module option values cannot serve as proof of repository ownership.
    for (const option of ["--title", "--redirect-warnings", "--env-file"]) {
      const command = `node ${option} ${runner} --import tsx scripts/worker.ts`;
      assert.deepEqual(listStudioProcesses(cwd, `900103 1 ${command}`, () => false), [], command);
    }
  });

  it("requires confirmed local cwd even for borrowed loaders, binaries, and absolute entrypoints", () => {
    const commands = [
      `node ${cwd}/node_modules/tsx/dist/cli.mjs scripts/worker.ts`,
      `node --require ${cwd}/node_modules/tsx/dist/preflight.cjs scripts/worker.ts`,
      `node --require=${cwd}/node_modules/tsx/dist/preflight.cjs scripts/worker.ts`,
      `node --import ${cwd}/node_modules/tsx/dist/loader.mjs scripts/worker.ts`,
      `node --import=file://${cwd}/node_modules/tsx/dist/loader.mjs scripts/worker.ts`,
      `node --loader ${cwd}/node_modules/tsx/dist/loader.mjs scripts/worker.ts`,
      `node ${cwd}/node_modules/next/dist/bin/next dev -p 3100`,
      `${cwd}/node_modules/node/bin/node --import tsx scripts/worker.ts`,
      `node --import tsx ${cwd}/scripts/worker.ts`,
      `node ${cwd}/scripts/studio.mjs`,
      "next-server (v16.3.5)",
    ];
    for (const command of commands) {
      for (const actualCwd of [cwd, "/other/project", undefined]) {
        let checks = 0;
        const rows = listStudioProcesses(cwd, `900104 1 ${command}`, (pid, directory) => {
          checks++;
          assert.equal(pid, 900104);
          assert.equal(directory, cwd);
          return actualCwd === directory;
        });
        const context = `${command}; actual cwd: ${actualCwd ?? "unavailable"}`;
        assert.equal(rows.length, actualCwd === cwd ? 1 : 0, context);
        assert.equal(checks, 1, context);
      }
    }
  });

  it("continues post-kill polling through transient group EPERM until confirmed gone", async (t) => {
    const target = { pid: 900105, ppid: 1, command: "synthetic probe target" };
    let killed = false;
    let postKillProbes = 0;
    const signals: (string | number)[] = [];
    t.mock.method(process, "kill", (pid: number, signal: string | number) => {
      assert.ok(pid === target.pid || pid === -target.pid);
      if (signal !== 0) {
        signals.push(signal);
        if (signal === "SIGKILL") killed = true;
        return true;
      }
      if (!killed) return true;
      if (pid === -target.pid && ++postKillProbes <= 2) {
        throw Object.assign(new Error("group is still being reaped"), { code: "EPERM" });
      }
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    assert.deepEqual(await stopStudioProcesses([target], { graceMs: 1, pollMs: 1 }), []);
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
    assert.ok(postKillProbes >= 3);
  });

  for (const denied of ["group", "pid"]) {
    it(`reports persistent ${denied} EPERM as a survivor, not successful shutdown`, async (t) => {
      const target = { pid: 900106, ppid: 1, command: "synthetic denied target" };
      const signals: (string | number)[] = [];
      t.mock.method(process, "kill", (pid: number, signal: string | number) => {
        assert.ok(pid === target.pid || pid === -target.pid);
        if (signal !== 0) signals.push(signal);
        const code = denied === "pid" && pid < 0 ? "ESRCH" : "EPERM";
        throw Object.assign(new Error("probe denied"), { code });
      });
      assert.deepEqual(await stopStudioProcesses([target], { graceMs: 1, pollMs: 1 }), [target]);
      assert.ok(signals.includes("SIGTERM"));
      assert.ok(signals.includes("SIGKILL"));
    });
  }

  for (const stallMs of [0, 200]) {
    it(`kills a surviving process group after its identified wrapper exits (parent stall ${stallMs}ms)`, { skip: process.platform === "win32", timeout: 15_000 }, async (t) => {
      const grandchild = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.send('ready')";
      const child = spawn(process.execPath, ["-e", `
        const { spawn } = require('node:child_process');
        const child = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        child.once('message', () => process.send(child.pid));
        process.on('SIGTERM', () => process.exit(0));
      `], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
      let stopped = false;
      t.after(async () => {
        if (!stopped) {
          await stopStudioProcesses([{ pid: child.pid!, ppid: process.pid, command: "synthetic wrapper" }], { graceMs: 10, pollMs: 10 });
        }
      });
      const [descendantPid] = await once(child, "message", { signal: AbortSignal.timeout(10_000) });
      const exited = once(child, "exit");
      const stopping = stopStudioProcesses([{ pid: child.pid!, ppid: process.pid, command: "synthetic wrapper" }], { graceMs: 150, pollMs: 10 });
      const completion = Promise.all([stopping, exited]);
      // Grace is a minimum wait before escalation, not a guarantee that the
      // parent will observe wrapper exit before that deadline under load.
      if (stallMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stallMs);
      const [survivors] = await completion;
      assert.deepEqual(survivors, []);
      assert.equal(processGroupAlive(child.pid), false);
      assert.throws(() => process.kill(descendantPid, 0), { code: "ESRCH" });
      stopped = true;
    });
  }
});
