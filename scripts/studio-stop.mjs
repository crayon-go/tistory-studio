#!/usr/bin/env node
// 이 프로젝트의 스튜디오(next dev + worker)를 확실히 중지한다.
//
//   npm run studio:stop
//
// 왜 필요한가: 스튜디오를 띄운 터미널을 닫으면 프로세스가 고아(ppid=1)로 남아
// Ctrl+C가 닿지 않는다. 그 상태로 3100 포트를 계속 잡고 있어서 `npm run studio`는
// EADDRINUSE로 실패하고, 사용자는 재시작했다고 생각하는데 실제로는 옛 워커가
// 계속 도는 상황이 된다(2026-07-31 실측: 나흘 묵은 워커가 발행을 처리했다).
//
// 다른 프로젝트를 건드리지 않도록, 이 저장소 경로에서 실행 중인 프로세스만 고른다.

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const GRACE_MS = 8_000;

// 스튜디오를 구성하는 실행 형태. argv 토큰과 정확히 맞춰본다 — `includes`로 문자열만
// 훑으면 이 경로를 언급하는 무관한 명령(예: pgrep 커맨드라인 자체)까지 잡혀 위험하다.
const STUDIO_ENTRIES = [
  /^scripts\/studio\.mjs$/,
  /^scripts\/worker\.ts$/,
  /(^|\/)next\/dist\/bin\/next$/,
  /(^|\/)tsx\/dist\/cli\.mjs$/,
];

export function listStudioProcesses(cwd, psOutput) {
  const output = psOutput ?? execFileSync("ps", ["-eo", "pid=,ppid=,command="], { encoding: "utf8" });
  const rows = [];
  for (const line of output.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!match) continue;
    const [, pid, ppid, command] = match;
    if (!isStudioProcess(command, cwd, Number(pid))) continue;
    rows.push({ pid: Number(pid), ppid: Number(ppid), command });
  }
  return rows;
}

/**
 * 이 저장소의 스튜디오 프로세스인지 판정한다.
 *
 * 두 조건을 모두 요구한다: (1) argv 토큰 중 하나가 스튜디오 진입점과 정확히 일치,
 * (2) 이 저장소 소속임이 확인됨(node_modules 절대경로 토큰 또는 실제 cwd 일치).
 * 남의 프로세스를 죽이는 사고를 막기 위해 확신이 없으면 제외한다.
 */
function isStudioProcess(command, cwd, pid) {
  // next-server는 argv에 진입점이 안 남으므로(프로세스 제목을 갈아씀) cwd로만 판정한다.
  if (/^next-server\b/.test(command.trim())) return commandCwdMatches(pid, cwd);
  const tokens = command.split(/\s+/);
  // 실행 파일이 node여야 한다. 이 경로를 인자로 언급하는 grep·pgrep·셸을 배제한다.
  if (!/(^|\/)node(\d+(\.\d+)*)?$/.test(tokens[0] ?? "")) return false;
  const entry = tokens.some((token) => STUDIO_ENTRIES.some((pattern) => pattern.test(token)));
  if (!entry) return false;
  const inThisRepo = tokens.some((token) => token.startsWith(path.join(cwd, "node_modules")));
  return inThisRepo || commandCwdMatches(pid, cwd);
}

// pid의 실제 작업 디렉토리를 확인해 다른 프로젝트의 동명 프로세스를 배제한다.
// lsof가 없거나 권한이 없으면 판단을 포기하고 false(제외)로 둔다 — 남의 프로세스를
// 죽이는 것보다 못 죽이는 쪽이 안전하다.
function commandCwdMatches(pid, cwd) {
  try {
    const out = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split("\n").some((line) => line.startsWith("n") && line.slice(1) === cwd);
  } catch {
    return false;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signal(pid, sig) {
  // 프로세스 그룹째 보내 자식(next-server 등)까지 함께 정리한다.
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, sig);
      return true;
    } catch (error) {
      if (error?.code === "ESRCH") continue;
      if (error?.code === "EPERM") continue;
    }
  }
  return false;
}

async function main() {
  const cwd = process.cwd();
  const found = listStudioProcesses(cwd);
  if (found.length === 0) {
    console.log("실행 중인 스튜디오 프로세스가 없습니다.");
    return;
  }
  // 슈퍼바이저를 먼저 정리하면 자식이 함께 죽는다. ppid=1(고아)도 여기서 잡힌다.
  const supervisors = found.filter((row) => row.command.includes("scripts/studio.mjs"));
  const targets = supervisors.length > 0 ? supervisors : found;
  for (const row of found) {
    const orphan = row.ppid === 1 ? " (고아 — 터미널이 닫혀 Ctrl+C가 닿지 않음)" : "";
    console.log(`  pid ${row.pid}${orphan}  ${row.command.slice(0, 90)}`);
  }
  for (const row of targets) signal(row.pid, "SIGTERM");
  console.log(`SIGTERM 전송: ${targets.map((row) => row.pid).join(", ")}`);

  const deadline = Date.now() + GRACE_MS;
  while (Date.now() < deadline) {
    if (!found.some((row) => alive(row.pid))) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const survivors = found.filter((row) => alive(row.pid));
  for (const row of survivors) {
    console.log(`SIGKILL: pid ${row.pid} (SIGTERM에 응답 없음)`);
    signal(row.pid, "SIGKILL");
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  const stubborn = found.filter((row) => alive(row.pid));
  if (stubborn.length > 0) {
    console.error(`중지 실패: ${stubborn.map((row) => row.pid).join(", ")}`);
    process.exitCode = 1;
    return;
  }
  console.log("스튜디오를 중지했습니다.");
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) void main();
