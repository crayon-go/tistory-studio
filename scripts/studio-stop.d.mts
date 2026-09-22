export function listStudioProcesses(
  cwd: string,
  psOutput?: string,
  cwdMatches?: (pid: number, cwd: string) => boolean
): { pid: number; ppid: number; command: string }[];

export function stopStudioProcesses(
  found: { pid: number; ppid: number; command: string }[],
  options?: { graceMs?: number; pollMs?: number }
): Promise<{ pid: number; ppid: number; command: string }[]>;
