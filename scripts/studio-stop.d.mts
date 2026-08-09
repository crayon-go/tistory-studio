export function listStudioProcesses(
  cwd: string,
  psOutput?: string
): { pid: number; ppid: number; command: string }[];
