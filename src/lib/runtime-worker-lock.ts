import Database from "better-sqlite3";
import fs from "node:fs";
import { runtimeJoin } from "./runtime-path";
import { readWorkerRuntimeStatus, runtimeDir, startWorkerHeartbeat } from "./runtime-status";

// Worker entrypoints must acquire admission before starting schedulers or claims.
export function startWorkerRuntime(owner: string): () => void {
  const dir = runtimeDir();
  fs.mkdirSync(dir, { recursive: true });
  const lock = new Database(runtimeJoin(dir, "worker-lock.sqlite"), { timeout: 0 });
  try {
    try {
      // A dedicated connection holds the OS-released lock, never the primary DB.
      // Never unlink this file: contenders must continue locking the same inode.
      lock.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if ((error as { code?: string }).code === "SQLITE_BUSY") {
        throw new Error("Worker admission refused: another worker holds the runtime lock.", { cause: error });
      }
      throw error;
    }

    // Older workers do not hold the lock. A stale heartbeat is not proof of death.
    // This is local-host compatibility, not fencing for concurrently started old binaries.
    const previous = readWorkerRuntimeStatus();
    if (previous.stoppedAt === null && previous.pid !== null) {
      let alive = true;
      if (Number.isSafeInteger(previous.pid) && previous.pid > 0) {
        try {
          process.kill(previous.pid, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false;
        }
      }
      if (alive) {
        throw new Error(`Worker admission refused: existing heartbeat owner ${previous.owner} (pid ${previous.pid}) may still be running.`);
      }
    }

    const stopHeartbeat = startWorkerHeartbeat(owner);
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      try {
        stopHeartbeat();
      } finally {
        lock.close();
      }
    };
  } catch (error) {
    lock.close();
    throw error;
  }
}
