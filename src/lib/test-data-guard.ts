import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runtimeJoin, runtimeResolve } from "./runtime-path";

function canonicalPath(input: string): string {
  let ancestor = runtimeResolve(input);
  const missing: string[] = [];
  for (;;) {
    try {
      return runtimeJoin(fs.realpathSync(ancestor), ...missing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // A dangling symlink is not a missing directory we can safely create.
      if (fs.lstatSync(ancestor, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error("Unresolvable data directory symlink");
      }
      missing.unshift(path.basename(ancestor));
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      ancestor = parent;
    }
  }
}

function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export function assertTestDataDir(dataDir: string): void {
  if (process.env.NODE_ENV !== "test" && process.env.NODE_TEST_CONTEXT === undefined) return;

  const fail = (reason: string): never => {
    throw new Error(`Unsafe test data directory: ${reason}. Run npm test to create an isolated sandbox; explicit TISTORY_DATA_DIR must be inside an OS temporary directory.`);
  };
  const explicit = process.env.TISTORY_DATA_DIR;
  if (!explicit?.trim()) fail("TISTORY_DATA_DIR is required in tests");

  try {
    const production = runtimeJoin(os.homedir(), ".tistory-studio");
    const candidates = [runtimeResolve(dataDir), runtimeResolve(explicit!)];
    if (candidates.some((candidate) => within(production, candidate))) {
      fail("the default production path is forbidden");
    }

    // Do not let TMPDIR=/private-data turn private data into an allowed temp root.
    const roots = [canonicalPath("/tmp"), canonicalPath("/var/tmp")];
    if (process.platform === "darwin") {
      const darwinTemp = canonicalPath(os.tmpdir()).match(/^\/private\/var\/folders\/[^/]+\/[^/]+\/T(?:\/|$)/)?.[0];
      if (darwinTemp) roots.push(runtimeResolve(darwinTemp));
    }
    const canonicalProduction = canonicalPath(production);
    for (const candidate of candidates) {
      const canonical = canonicalPath(candidate);
      if (within(canonicalProduction, canonical)) fail("the default production path is forbidden");
      if (!roots.some((root) => canonical !== root && within(root, canonical))) {
        fail("the resolved path is not a private directory inside OS temporary storage");
      }
      if (fs.lstatSync(runtimeJoin(candidate, "studio.db"), { throwIfNoEntry: false })?.isSymbolicLink()) {
        fail("studio.db must not be a symlink");
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Unsafe test data directory:")) throw error;
    fail(`path validation failed (${(error as NodeJS.ErrnoException).code ?? "unresolvable path"})`);
  }
}

export function assertTestBackupDir(backupDir: string, dataDir: string): void {
  if (process.env.NODE_ENV !== "test" && process.env.NODE_TEST_CONTEXT === undefined) return;
  assertTestDataDir(dataDir);
  const root = canonicalPath(dataDir);
  const candidate = canonicalPath(backupDir);
  if (candidate === root || !within(root, candidate)) {
    throw new Error("Unsafe test backup directory: backups must be inside the current test data directory.");
  }
}
