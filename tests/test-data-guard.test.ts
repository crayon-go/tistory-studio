import assert from "node:assert/strict";
import { after, test } from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sandbox = process.env.TISTORY_DATA_DIR;
assert.ok(sandbox, "Run npm test -- tests/test-data-guard.test.ts");
assert.match(path.basename(sandbox), /^tistory-test-/, "Guard tests require the npm test bootstrap sandbox");
assert.equal(fs.realpathSync(path.dirname(sandbox)), fs.realpathSync(os.tmpdir()));
assert.equal(fs.lstatSync(sandbox).isSymbolicLink(), false);
const root = fs.mkdtempSync(path.join(sandbox, "guard-"));
const project = process.cwd();
const databaseModule = path.join(project, "src/lib/db.ts");
const guardModule = path.join(project, "src/lib/test-data-guard.ts");
const backupsModule = path.join(project, "src/lib/backups.ts");
const runner = path.join(project, "scripts/test.mjs");
after(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture() {
  const dir = fs.mkdtempSync(path.join(root, "case-"));
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  return { dir, home, production: path.join(home, ".tistory-studio"), data: path.join(dir, "data") };
}

function run(home: string, args: string[], env: Partial<NodeJS.ProcessEnv> = {}) {
  return spawnSync(process.execPath, args, {
    cwd: project,
    encoding: "utf8",
    timeout: 30_000,
    // Never expose the actual home or inherit production configuration in probes.
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: os.tmpdir(), NODE_ENV: "test", ...env },
  });
}

function probe(home: string, env: Partial<NodeJS.ProcessEnv> = {}, code = `require(${JSON.stringify(databaseModule)}).db();`) {
  return run(home, ["--import", "tsx", "--eval", code], env);
}

function rejected(result: ReturnType<typeof run>) {
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr + result.stdout, /Unsafe test data directory:.*Run npm test/);
}

test("test mode requires an explicit directory before import can mkdir or open", () => {
  const f = fixture();
  rejected(probe(f.home));
  rejected(probe(f.home, { TISTORY_DATA_DIR: "" }));
  assert.equal(fs.existsSync(f.production), false);
});

test("NODE_TEST_CONTEXT alone guards imports, including an empty context value", () => {
  const f = fixture();
  for (const context of ["child-v8", ""]) {
    rejected(probe(f.home, { NODE_ENV: "development", NODE_TEST_CONTEXT: context }));
  }
  assert.equal(fs.existsSync(f.production), false);
});

test("direct node --test detects its own context before late per-file assignments", () => {
  const f = fixture();
  const file = path.join(f.dir, "direct.test.ts");
  fs.writeFileSync(file, `import ${JSON.stringify(databaseModule)};
    process.env.TISTORY_DATA_DIR = ${JSON.stringify(f.data)};
  `);
  rejected(run(f.home, ["--import", "tsx", "--test", file], { NODE_ENV: "development" }));
  assert.equal(fs.existsSync(f.production), false);
  assert.equal(fs.existsSync(f.data), false);
});

test("explicit default production paths and aliases are forbidden even in a temporary HOME", () => {
  const f = fixture();
  rejected(probe(f.home, { TISTORY_DATA_DIR: f.production }));
  rejected(probe(f.home, { TISTORY_DATA_DIR: path.join(f.production, "nested") }));
  assert.equal(fs.existsSync(f.production), false);
  fs.mkdirSync(f.production);
  const sentinel = path.join(f.production, "studio.db");
  fs.writeFileSync(sentinel, "fake private data: must not be opened");
  const alias = path.join(f.dir, "alias");
  fs.symlinkSync(f.production, alias);
  rejected(probe(f.home, { TISTORY_DATA_DIR: alias }));
  assert.equal(fs.readFileSync(sentinel, "utf8"), "fake private data: must not be opened");
  assert.deepEqual(fs.readdirSync(f.production), ["studio.db"]);
});

test("non-temp missing paths and symlink ancestors are rejected before mkdir", () => {
  const f = fixture();
  // Only the symlink is created. No files are created in the non-temp target.
  const privatePath = path.join(project, `guard-private-${path.basename(f.dir)}`, "data");
  const link = path.join(f.dir, "escape");
  fs.symlinkSync(project, link);
  rejected(probe(f.home, { TISTORY_DATA_DIR: privatePath }));
  rejected(probe(f.home, {
    TISTORY_DATA_DIR: path.join(link, `guard-private-${path.basename(f.dir)}`, "data"),
  }, `
    process.env.TMPDIR = ${JSON.stringify(project)};
    require(${JSON.stringify(databaseModule)}).db();
  `));
  assert.equal(fs.existsSync(path.dirname(privatePath)), false);
});

test("canonical temp aliases with missing descendants can open a sandbox database", () => {
  const f = fixture();
  const alias = path.join(f.dir, "alias");
  fs.symlinkSync(f.home, alias);
  const result = probe(f.home, { TISTORY_DATA_DIR: path.join(alias, "new", "data") }, `
    const { db, closeDb } = require(${JSON.stringify(databaseModule)});
    db().prepare('SELECT 1').get();
    closeDb();
  `);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(path.join(f.home, "new/data/studio.db")), true);
  assert.equal(fs.existsSync(f.production), false);
});

test("studio.db symlinks, including dangling ones, are rejected before opening", () => {
  const f = fixture();
  fs.mkdirSync(f.data);
  const target = path.join(f.dir, "fake-private.db");
  const link = path.join(f.data, "studio.db");
  fs.symlinkSync(target, link);
  rejected(probe(f.home, { TISTORY_DATA_DIR: f.data }));
  assert.equal(fs.existsSync(target), false);
  fs.writeFileSync(target, "untouched");
  rejected(probe(f.home, { TISTORY_DATA_DIR: f.data }));
  assert.equal(fs.readFileSync(target, "utf8"), "untouched");
  assert.deepEqual(fs.readdirSync(f.data), ["studio.db"]);
});

test("the open guard rechecks a studio.db symlink installed after import", () => {
  const f = fixture();
  rejected(probe(f.home, { TISTORY_DATA_DIR: f.data }, `
    const { db } = require(${JSON.stringify(databaseModule)});
    require('node:fs').symlinkSync(${JSON.stringify(path.join(f.dir, "untouched.db"))}, ${JSON.stringify(path.join(f.data, "studio.db"))});
    db();
  `));
  assert.equal(fs.existsSync(path.join(f.dir, "untouched.db")), false);
});

test("late test mode cannot open a production path frozen by an earlier import", () => {
  const f = fixture();
  rejected(probe(f.home, { NODE_ENV: "development" }, `
    const { db } = require(${JSON.stringify(databaseModule)});
    process.env.NODE_ENV = 'test';
    process.env.TISTORY_DATA_DIR = ${JSON.stringify(f.data)};
    db();
  `));
  assert.deepEqual(fs.readdirSync(f.production), []);
  assert.equal(fs.existsSync(f.data), false);
});

test("safe late per-file fixtures remain allowed, but unsafe reassignment fails", () => {
  const f = fixture();
  const result = probe(f.home, { TISTORY_DATA_DIR: f.data }, `
    const assert = require('node:assert/strict');
    const { db, closeDb } = require(${JSON.stringify(databaseModule)});
    process.env.TISTORY_DATA_DIR = ${JSON.stringify(path.join(f.dir, "other-fixture"))};
    db();
    process.env.TISTORY_DATA_DIR = ${JSON.stringify(f.production)};
    assert.throws(() => db(), /Unsafe test data directory/);
    closeDb();
  `);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(f.production), false);
});

test("development and production guards are no-ops outside test contexts", () => {
  const f = fixture();
  for (const mode of ["development", "production"] as const) {
    const result = probe(f.home, { NODE_ENV: mode }, `
      require(${JSON.stringify(guardModule)}).assertTestDataDir(${JSON.stringify(f.production)});
    `);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(fs.existsSync(f.production), false);
});

test("backup overrides and symlinks cannot escape a test's data fixture", () => {
  const f = fixture();
  fs.mkdirSync(f.data);
  const outside = path.join(f.dir, "outside-backups");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "keep"), "untouched");
  const alias = path.join(f.data, "backup-alias");
  fs.symlinkSync(outside, alias);
  for (const backupDir of [outside, alias, f.production, f.data]) {
    const result = probe(f.home, { TISTORY_DATA_DIR: f.data, TISTORY_BACKUP_DIR: backupDir }, `require(${JSON.stringify(backupsModule)}).backupDir();`);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr + result.stdout, /Unsafe test backup directory/);
  }
  assert.deepEqual(fs.readdirSync(outside), ["keep"]);
  assert.equal(fs.existsSync(f.production), false);
});

test("bootstrap forwards focused paths/options, sets env before imports, and cleans only its own root", () => {
  const f = fixture();
  const file = path.join(f.dir, "bootstrap.test.ts");
  const record = path.join(f.dir, "sandbox-path");
  fs.mkdirSync(f.data);
  fs.writeFileSync(path.join(f.data, "keep"), "owned by caller");
  fs.writeFileSync(file, `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { test } from 'node:test';
    import { dataDir } from ${JSON.stringify(databaseModule)};
    import { backupDir, createDbBackup } from ${JSON.stringify(backupsModule)};
    fs.writeFileSync(${JSON.stringify(record)}, dataDir());
    test('selected', async () => {
      assert.equal(process.env.NODE_ENV, 'test');
      assert.equal(dataDir(), process.env.TISTORY_DATA_DIR);
      assert.equal(fs.statSync(dataDir()).mode & 0o777, 0o700);
      assert.notEqual(dataDir(), ${JSON.stringify(f.data)});
      assert.equal(backupDir(), dataDir() + '/backups');
      assert.equal(process.env.AWS_BEARER_TOKEN_BEDROCK, undefined);
      assert.equal(process.env.AZURE_OPENAI_API_KEY, undefined);
      assert.equal(process.env.NODE_OPTIONS, undefined);
      await createDbBackup();
    });
    test('must be filtered out', () => { throw new Error('argument forwarding failed'); });
  `);
  const result = run(f.home, [runner, "--test-name-pattern=^selected$", file], {
    TISTORY_DATA_DIR: f.data, TISTORY_BACKUP_DIR: f.data, NODE_ENV: "production",
    AWS_BEARER_TOKEN_BEDROCK: "synthetic-secret", AZURE_OPENAI_API_KEY: "synthetic-secret",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const childRoot = fs.readFileSync(record, "utf8");
  assert.equal(fs.existsSync(childRoot), false);
  assert.equal(fs.readFileSync(path.join(f.data, "keep"), "utf8"), "owned by caller");
  assert.deepEqual(fs.readdirSync(f.data), ["keep"]);
  assert.equal(fs.existsSync(f.production), false);

  const failed = run(f.home, [runner, file], { TISTORY_DATA_DIR: f.data });
  assert.ifError(failed.error);
  assert.equal(failed.status, 1, failed.stderr + failed.stdout);
  assert.equal(fs.existsSync(fs.readFileSync(record, "utf8")), false);
  assert.equal(fs.readFileSync(path.join(f.data, "keep"), "utf8"), "owned by caller");
});
