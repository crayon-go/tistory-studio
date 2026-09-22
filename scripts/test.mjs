import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedTestEnv } from "./test-env.mjs";

const projectDir = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const files = args.some((arg) => !arg.startsWith("-") && arg.endsWith(".test.ts"))
  ? []
  : fs.readdirSync(path.join(projectDir, "tests"))
    .filter((name) => name.endsWith(".test.ts"))
    .sort()
    .map((name) => path.join(projectDir, "tests", name));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-test-"));
let child;
const interrupt = () => child?.kill("SIGINT");
const terminate = () => child?.kill("SIGTERM");
try {
  fs.chmodSync(root, 0o700);
  fs.mkdirSync(path.join(root, "home"), { mode: 0o700 });
  fs.mkdirSync(path.join(root, "environment"), { mode: 0o700 });
  child = spawn(process.execPath, ["--import", new URL("./test-network-guard.mjs", import.meta.url).href, "--import", "tsx", "--test", ...args, ...files], {
    cwd: projectDir,
    stdio: "inherit",
    env: isolatedTestEnv(root),
  });
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  process.exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve(code ?? (128 + (os.constants.signals[signal] ?? 1))));
  });
} finally {
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", terminate);
  // Never clean an inherited TISTORY_DATA_DIR or a fixture owned by a test file.
  fs.rmSync(root, { recursive: true, force: true });
}
