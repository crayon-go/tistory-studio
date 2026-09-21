import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { it } from "node:test";

it("refuses --apply before opening a database or browser without a shared write lease", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harvest-monetize-test-"));
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/harvest-monetize.ts", "--apply"], {
      encoding: "utf8", env: { ...process.env, TISTORY_DATA_DIR: dir }, timeout: 20_000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--apply는 현재 사용할 수 없습니다.*쓰기 잠금/);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
