export interface StudioChildSpec {
  name: string;
  command: string;
  args?: string[];
}

export interface StudioExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  unexpected: boolean;
  error?: Error;
}

export interface StudioResult {
  code: number;
  signal: NodeJS.Signals;
  exits: Record<string, StudioExit>;
}

export function startSupervisor(options?: {
  specs?: StudioChildSpec[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: import("node:child_process").StdioOptions;
  timeoutMs?: number;
  installSignalHandlers?: boolean;
  production?: boolean;
  port?: number | string;
  loadEnv?: boolean;
}): {
  children: { name: string; process: import("node:child_process").ChildProcess }[];
  done: Promise<StudioResult>;
  shutdown(signal?: NodeJS.Signals): Promise<StudioResult>;
  forceShutdown(): Promise<StudioResult>;
};

export function signalProcessGroup(
  child: import("node:child_process").ChildProcess,
  signal: NodeJS.Signals
): void;

export function resolveStudioPort(value?: string | number | null): number;

export function resolveShutdownTimeout(value?: string | number | null): number;

export function processGroupAlive(pid: number | undefined): boolean;

export function describePortHolder(
  port: number,
  execImpl?: typeof import("node:child_process").execFileSync
): { pid: number; ppid: number | null; orphan: boolean } | null;
