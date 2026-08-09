// 실행 중인 워커가 지금 디스크에 있는 코드로 돌고 있는지 확인한다.
//
// 워커(`tsx scripts/worker.ts`)는 핫리로드가 없다. 코드를 고쳐도 재시작하지 않으면
// 옛 코드가 계속 작업을 처리한다 — 발행처럼 외부에 부작용을 남기는 작업이 조용히
// 옛 경로로 실행되는 게 가장 위험하다.
//
// 실제 사고(2026-07-31): 터미널이 닫혀 고아가 된 07-27 워커가 3100 포트를 잡은 채로
// 계속 돌았다. 임시저장 인계 모드를 구현해 넣었는데도 옛 워커에는 그 코드가 없어
// 나흘간 '최종 발행 클릭 → 캡차 차단' 실패를 반복했다. 재시작이 실패한 것도
// (EADDRINUSE) 눈치채지 못했다.
//
// 그래서 워커 기동 시각과 워커가 쓰는 소스 파일의 mtime을 비교해, 코드가 더 새로우면
// 발행 배치를 아예 막는다. 오탐(관계없는 파일 수정)보다 옛 코드로 발행하는 쪽이
// 훨씬 비싸므로 보수적으로 막는 게 맞다.

import fs from "node:fs";
import path from "node:path";
import { readWorkerRuntimeStatus } from "./runtime-status";

// 워커가 실제로 import하는 코드가 사는 곳. 여기 파일이 워커 기동보다 새로우면 stale.
const WATCHED = [
  { dir: "src/lib", recursive: true },
  { dir: "scripts", recursive: false },
];

// 워커와 무관한(웹 전용) 파일 수정으로 발행이 막히지 않게 제외한다.
const IGNORED_BASENAMES = new Set(["studio.mjs", "studio.d.mts"]);

export interface WorkerFreshness {
  // stale = 워커보다 새로운 코드가 있음(재시작 필요)
  // fresh = 워커가 현재 코드로 돌고 있음
  // not_running = 워커가 안 돌거나 heartbeat이 끊김
  // unknown = 판정 근거를 못 읽음(막지 않는다)
  state: "fresh" | "stale" | "not_running" | "unknown";
  detail: string;
  workerStartedAt: string | null;
  workerPid: number | null;
  newestFile: string | null;
  newestFileAt: string | null;
}

export interface WorkerFreshnessOptions {
  cwd?: string;
  nowMs?: number;
}

export function checkWorkerFreshness(options: WorkerFreshnessOptions = {}): WorkerFreshness {
  const cwd = options.cwd ?? process.cwd();
  const worker = readWorkerRuntimeStatus(options.nowMs);
  const base: WorkerFreshness = {
    state: "unknown",
    detail: "",
    workerStartedAt: worker.startedAt,
    workerPid: worker.pid,
    newestFile: null,
    newestFileAt: null,
  };

  if (worker.status !== "running") {
    return {
      ...base,
      state: "not_running",
      detail:
        worker.status === "stale"
          ? `워커 heartbeat이 끊겼습니다(마지막 ${worker.heartbeatAt ?? "기록 없음"}). 스튜디오를 재시작하세요.`
          : "워커가 실행 중이 아닙니다. `npm run studio`로 시작하세요.",
    };
  }

  const startedMs = worker.startedAt ? Date.parse(worker.startedAt) : NaN;
  if (!Number.isFinite(startedMs)) {
    return { ...base, state: "unknown", detail: "워커 기동 시각을 읽지 못했습니다." };
  }

  const newest = newestSourceFile(cwd);
  if (!newest) {
    return { ...base, state: "unknown", detail: "소스 파일 mtime을 읽지 못했습니다." };
  }

  const result: WorkerFreshness = {
    ...base,
    newestFile: newest.file,
    newestFileAt: new Date(newest.mtimeMs).toISOString(),
  };

  if (newest.mtimeMs <= startedMs) {
    return { ...result, state: "fresh", detail: `워커가 현재 코드로 실행 중입니다(pid ${worker.pid}).` };
  }

  const behindMinutes = Math.round((newest.mtimeMs - startedMs) / 60_000);
  return {
    ...result,
    state: "stale",
    detail:
      `실행 중인 워커(pid ${worker.pid}, ${formatLocal(startedMs)} 시작)가 옛 코드로 돌고 있습니다. ` +
      `${newest.file}이 ${behindMinutes}분 더 새롭습니다. ` +
      "워커는 핫리로드가 없어 재시작해야 반영됩니다 — `npm run studio:stop` 후 `npm run studio`.",
  };
}

function newestSourceFile(cwd: string): { file: string; mtimeMs: number } | null {
  let newest: { file: string; mtimeMs: number } | null = null;
  for (const target of WATCHED) {
    for (const file of walk(path.join(cwd, target.dir), target.recursive)) {
      if (IGNORED_BASENAMES.has(path.basename(file))) continue;
      if (!/\.(ts|tsx|mts|mjs)$/.test(file)) continue;
      let mtimeMs: number;
      try {
        mtimeMs = fs.statSync(file).mtimeMs;
      } catch {
        continue;
      }
      if (!newest || mtimeMs > newest.mtimeMs) {
        newest = { file: path.relative(cwd, file), mtimeMs };
      }
    }
  }
  return newest;
}

function walk(dir: string, recursive: boolean): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (recursive) files.push(...walk(full, true));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

function formatLocal(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
