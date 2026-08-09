import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { describePortHolder } from "../scripts/studio.mjs";
import { listStudioProcesses } from "../scripts/studio-stop.mjs";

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

  it("selects only this project's studio processes", () => {
    // ps 출력만 주면 lsof(cwd 확인)를 못 쓰므로 node_modules 절대경로가 박힌 것만 잡힌다.
    // pid 100(슈퍼바이저)은 실환경에서 cwd 확인으로 잡힌다.
    const rows = listStudioProcesses(cwd, ps);
    assert.deepEqual(rows.map((row) => row.pid).sort((a, b) => a - b), [101, 102, 103]);
  });

  it("excludes other projects' next dev and workers", () => {
    const pids = listStudioProcesses(cwd, ps).map((row) => row.pid);
    assert.equal(pids.includes(200), false);
    assert.equal(pids.includes(201), false);
    assert.equal(pids.includes(300), false);
  });

  it("does not match unrelated commands that merely mention the paths", () => {
    // 이 오탐을 방치하면 `npm run studio:stop`이 남의 셸·grep을 죽인다.
    const pids = listStudioProcesses(cwd, ps).map((row) => row.pid);
    assert.equal(pids.includes(400), false);
    assert.equal(pids.includes(401), false);
  });
});
