#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { loadEnvConfig } = require("@next/env");
const DEFAULT_TIMEOUT_MS = 30_000;

export function startSupervisor(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  if (options.loadEnv !== false) loadEnvConfig(cwd);
  const production = options.production ?? process.argv.includes("--production");
  const port = resolveStudioPort(options.port ?? options.env?.STUDIO_PORT ?? process.env.STUDIO_PORT);
  const specs = options.specs ?? [
    {
      name: "next",
      command: process.execPath,
      args: [
        require.resolve("next/dist/bin/next"),
        production ? "start" : "dev",
        "-H",
        "127.0.0.1",
        "-p",
        String(port),
      ],
    },
    {
      name: "worker",
      command: process.execPath,
      args: [require.resolve("tsx/cli"), "scripts/worker.ts"],
    },
  ];
  const spawnImpl = options.spawnImpl ?? spawn;
  const timeoutMs = resolveShutdownTimeout(options.timeoutMs ?? options.env?.STUDIO_SHUTDOWN_TIMEOUT_MS ?? process.env.STUDIO_SHUTDOWN_TIMEOUT_MS);
  const children = specs.map((spec) => ({
    name: spec.name,
    process: spawnImpl(spec.command, spec.args ?? [], {
      cwd,
      env: options.env ?? process.env,
      stdio: options.stdio ?? "inherit",
      detached: process.platform !== "win32",
    }),
  }));
  let stopping = false;
  let finished = false;
  let shutdownSignal = "SIGTERM";
  let forceTimer;
  let groupTimer;
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  const exited = new Map();

  function finishIfDone() {
    if (finished) return;
    if (exited.size !== children.length) return;
    if (children.some((child) => processGroupAlive(child.process.pid))) return;
    if (forceTimer) clearTimeout(forceTimer);
    if (groupTimer) clearInterval(groupTimer);
    finished = true;
    uninstall();
    const unexpected = [...exited.values()].find((exit) => exit.unexpected);
    resolveDone({
      code: unexpected ? unexpected.code || 1 : 0,
      signal: shutdownSignal,
      exits: Object.fromEntries(exited),
    });
  }

  function shutdown(signal = "SIGTERM") {
    if (stopping || finished) return done;
    stopping = true;
    shutdownSignal = signal;
    for (const child of children) signalProcessGroup(child.process, signal);
    groupTimer = setInterval(finishIfDone, 25);
    forceTimer = setTimeout(() => {
      for (const child of children) {
        signalProcessGroup(child.process, "SIGKILL");
      }
      finishIfDone();
    }, timeoutMs);
    finishIfDone();
    return done;
  }

  function forceShutdown() {
    if (finished) return done;
    if (!stopping) shutdown();
    if (forceTimer) clearTimeout(forceTimer);
    for (const child of children) {
      signalProcessGroup(child.process, "SIGKILL");
    }
    finishIfDone();
    return done;
  }

  for (const child of children) {
    child.process.once("error", (error) => {
      if (!exited.has(child.name)) {
        exited.set(child.name, { code: 1, signal: null, error, unexpected: !stopping });
      }
      if (!stopping) shutdown("SIGTERM");
      finishIfDone();
    });
    child.process.once("exit", (code, signal) => {
      if (!exited.has(child.name)) {
        exited.set(child.name, { code, signal, unexpected: !stopping });
      }
      if (!stopping) shutdown("SIGTERM");
      finishIfDone();
    });
  }

  const onSigint = () => stopping ? forceShutdown() : shutdown("SIGINT");
  const onSigterm = () => stopping ? forceShutdown() : shutdown("SIGTERM");
  function install() {
    if (options.installSignalHandlers === false) return;
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
  }
  function uninstall() {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
  }
  install();
  return { children, done, shutdown, forceShutdown };
}

export function resolveStudioPort(value) {
  if (value === undefined || value === null || value === "") return 3100;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("STUDIO_PORT must be an integer between 1 and 65535");
  }
  return port;
}

export function resolveShutdownTimeout(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_TIMEOUT_MS;
  const timeout = Number(value);
  if (!Number.isSafeInteger(timeout) || timeout <= 0) {
    throw new Error("STUDIO_SHUTDOWN_TIMEOUT_MS must be a positive integer");
  }
  return timeout;
}

export function processGroupAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(process.platform === "win32" ? pid : -pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    // macOS can return EPERM while a killed group is being reaped. It can
    // also mean permission denied; neither confirms that the group is gone.
    if (error?.code === "EPERM") return true;
    throw error;
  }
}

export function signalProcessGroup(child, signal) {
  if (!child.pid) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

/**
 * 포트를 이미 누가 잡고 있으면 어느 프로세스인지 알려주고 시작을 멈춘다.
 *
 * 그냥 시작하면 next dev가 `EADDRINUSE`만 뱉고 죽는데, 그 메시지로는 "옛 스튜디오가
 * 아직 살아 있다"는 걸 알 수 없다. 실제로 이 때문에 재시작이 실패한 걸 눈치채지
 * 못하고 나흘 묵은 워커가 계속 발행을 처리했다(2026-07-31). 여기서 원인과
 * 해결 명령(`npm run studio:stop`)을 직접 알려준다.
 */
export function describePortHolder(port, execImpl = execFileSync) {
  let output;
  try {
    output = execImpl("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpn"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null; // lsof 없음 또는 리스너 없음
  }
  const pid = output.split("\n").find((line) => line.startsWith("p"))?.slice(1);
  if (!pid) return null;
  let ppid = null;
  try {
    ppid = Number(execImpl("ps", ["-o", "ppid=", "-p", pid], { encoding: "utf8" }).trim());
  } catch {
    // ppid를 못 읽어도 pid만으로 안내한다.
  }
  return { pid: Number(pid), ppid, orphan: ppid === 1 };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  loadEnvConfig(process.cwd());
  const port = resolveStudioPort(process.env.STUDIO_PORT);
  const holder = process.platform === "win32" ? null : describePortHolder(port);
  if (holder) {
    const orphanNote = holder.orphan
      ? " 이 프로세스는 고아(ppid=1)라 터미널을 닫아 Ctrl+C가 닿지 않습니다."
      : "";
    console.error(
      `포트 ${port}을 이미 pid ${holder.pid}이 사용 중입니다.${orphanNote}\n` +
        "옛 스튜디오가 살아 있으면 워커도 옛 코드로 계속 돕니다. 먼저 중지하세요:\n" +
        "  npm run studio:stop"
    );
    process.exitCode = 1;
  } else {
    const supervisor = startSupervisor({ loadEnv: false, port });
    supervisor.done.then((result) => {
      process.exitCode = result.code || (result.signal === "SIGINT" ? 130 : 0);
    });
  }
}
