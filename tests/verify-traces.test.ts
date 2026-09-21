import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { verifyTraces } from "../scripts/verify-traces";
import { assertTestDataDir } from "../src/lib/test-data-guard";

function fixture(t: TestContext, distName = "build/current") {
  const sandbox = process.env.TISTORY_DATA_DIR ?? "";
  assertTestDataDir(sandbox);
  const temporary = fs.mkdtempSync(path.join(sandbox, "verify-traces-"));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const root = path.join(temporary, "project");
  const dist = path.join(root, distName);
  fs.mkdirSync(path.join(dist, "server"), { recursive: true });
  const file = (name: string, contents = "synthetic fixture, not production data") => {
    const target = path.resolve(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
    return target;
  };
  const manifest = (name: string, references: string[]) => {
    const target = path.join(dist, name);
    return file(path.relative(root, target), JSON.stringify({ version: 1, files: references.map((reference) => path.relative(path.dirname(target), path.resolve(root, reference))) }));
  };
  return { root, dist, distName, file, manifest, check: () => verifyTraces(root, distName) };
}

it("checks every root and nested server trace, accepting runtime sources, native dependencies and current chunks", (t) => {
  const f = fixture(t);
  const allowed = [
    "src/lib/db.ts", "src/lib/nested/helper.ts", "scripts/worker.ts", "envConfig.ts",
    "package.json", "next.config.ts", "next.config.mjs", "next.config.js", "tsconfig.json",
    "node_modules/better-sqlite3/build/Release/better_sqlite3.node",
    "node_modules/example/tests/credentials.json", "node_modules/example/.env.example",
    "node_modules/example/test.sqlite-wal", "node_modules/example/private.key",
    `${f.distName}/server/chunks/current.js`, `${f.distName}/server/app/page.js`,
  ];
  allowed.forEach((name) => f.file(name));
  f.manifest("next-server.js.nft.json", allowed);
  f.manifest("next-minimal-server.js.nft.json", []);
  f.manifest("server/app/api/deep/route.js.nft.json", allowed);
  f.manifest("server/app/page.js.nft.json", []);
  f.manifest("server/app/cache/page.js.nft.json", []);
  f.manifest("server/app/static/page.js.nft.json", []);
  for (const ignored of ["cache/ignored.nft.json", "static/ignored.nft.json", "build/ignored.nft.json"]) {
    f.file(`${f.distName}/${ignored}`, "not JSON");
  }
  const result = f.check();
  assert.deepEqual(result.failures, []);
  assert.equal(result.manifestCount, 6);
  assert.equal(result.serverManifestCount, 4);
  assert.equal(result.rootManifestCount, 2);
  assert.equal(result.referenceCount, allowed.length * 2);
  assert.equal(result.uniqueFileCount, allowed.length);
});

it("rejects old builds, unrelated source/scripts, and local data in any manifest", (t) => {
  const f = fixture(t);
  const rejected = [
    ".next/server/chunks/old.js", "build/previous/server/app/page.js", "build/current-old/server/chunk.js",
    "tests/example.test.ts", "docs/notes.md", "data/image.png", "tmp_img/image.png",
    ".playwright-session/state.json", "src/app/page.tsx", "src/components/Button.tsx",
    "src/library/not-lib.ts", "scripts/seed.ts", "notes.json",
  ];
  rejected.forEach((name) => f.file(name));
  f.manifest("server/app/deep/route.js.nft.json", rejected);
  f.manifest("next-server.js.nft.json", [rejected[0]]);
  const result = f.check();
  assert.equal(result.failures.length, rejected.length + 1);
  assert.ok(result.failures.every((failure) => failure.includes("unapproved local file")));
});

it("rejects environment, database sidecars and credentials even under the current build prefix", (t) => {
  const f = fixture(t);
  const sensitive = [
    ".env", ".env.local", "studio.db", "studio.db-wal", "studio.db-shm", "studio.db-journal",
    "database.sqlite", "database.sqlite-wal", "database.sqlite3-shm", "credentials.json",
    "service-account.json", "private-settings.json", "oauth-token.json", "tistory-session.json",
    "secrets.json", "private.key", "certificate.pem", "identity.p12", "identity.pfx", "id_ed25519",
  ];
  const references = sensitive.flatMap((name) => [name, `${f.distName}/${name}`]);
  references.forEach((name) => f.file(name, "DO_NOT_PRINT_SECRET_CONTENTS"));
  f.manifest("server/app/route.js.nft.json", references);
  const result = f.check();
  assert.equal(result.failures.length, references.length);
  assert.ok(result.failures.every((failure) => failure.includes("sensitive local file")));
  assert.ok(!JSON.stringify(result).includes("DO_NOT_PRINT_SECRET_CONTENTS"));
});

it("allows generated npm/native symlinks back into project dependencies", (t) => {
  const f = fixture(t);
  const target = f.file("node_modules/native/build/addon.node");
  const generated = path.join(f.dist, "server/node_modules/native-external");
  fs.mkdirSync(path.dirname(generated), { recursive: true });
  fs.symlinkSync(path.relative(path.dirname(generated), path.dirname(target)), generated, "dir");
  f.manifest("server/app/route.js.nft.json", [
    `${f.distName}/server/node_modules/native-external`,
    `${f.distName}/server/node_modules/native-external/addon.node`,
  ]);
  assert.deepEqual(f.check().failures, []);
});

it("rejects external references and nested symlinks to external or disallowed internal files", (t) => {
  const f = fixture(t);
  const outside = f.file("../outside/fixture.js");
  const data = f.file("data/credentials.json");
  f.file("src/lib/placeholder.ts");
  fs.symlinkSync(path.dirname(outside), path.join(f.root, "src/lib/outer"), "dir");
  fs.symlinkSync("outer", path.join(f.root, "src/lib/nested"), "dir");
  fs.symlinkSync(data, path.join(f.root, "src/lib/innocent.ts"));
  fs.mkdirSync(path.join(f.root, "node_modules/alias"), { recursive: true });
  fs.symlinkSync(data, path.join(f.root, "node_modules/alias/index.js"));
  fs.symlinkSync(path.dirname(outside), path.join(f.root, "node_modules/external"), "dir");
  fs.symlinkSync(f.file("build/old/chunk.js"), path.join(f.dist, "innocent.js"));
  f.manifest("server/app/route.js.nft.json", [
    "../outside/fixture.js", "src/lib/nested/fixture.js", "src/lib/innocent.ts", "node_modules/alias/index.js",
    "node_modules/external/fixture.js", `${f.distName}/innocent.js`,
  ]);
  const result = f.check();
  assert.equal(result.failures.length, 6);
  assert.equal(result.failures.filter((failure) => failure.includes("escapes project root")).length, 3);
  assert.equal(result.failures.filter((failure) => failure.includes("sensitive local file")).length, 2);
  assert.equal(result.failures.filter((failure) => failure.includes("unapproved local file")).length, 1);
});

it("validates dist arguments before walking, including nested symlink escapes", (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, "../outside"));
  fs.symlinkSync("../outside", path.join(f.root, "escape"), "dir");
  fs.symlinkSync("escape", path.join(f.root, "nested"), "dir");
  fs.symlinkSync(f.dist, path.join(f.root, "build-alias"), "dir");
  for (const dist of ["", ".", "..", "../outside", path.dirname(f.root), "escape", "nested", "build-alias", "missing"]) {
    const result = verifyTraces(f.root, dist);
    assert.equal(result.manifestCount, 0);
    assert.equal(result.failures.length, 1);
    assert.match(result.failures[0], /Invalid dist directory/);
  }
});

it("defaults to .next or the isolated build environment, with explicit arguments taking precedence", (t) => {
  const f = fixture(t, ".next");
  f.manifest("server/page.js.nft.json", []);
  const previous = process.env.TISTORY_E2E_DIST_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.TISTORY_E2E_DIST_DIR;
    else process.env.TISTORY_E2E_DIST_DIR = previous;
  });
  delete process.env.TISTORY_E2E_DIST_DIR;
  assert.deepEqual(verifyTraces(f.root).failures, []);
  process.env.TISTORY_E2E_DIST_DIR = "absent-build";
  assert.match(verifyTraces(f.root).failures[0], /Invalid dist/);
  assert.deepEqual(f.check().failures, []);
  f.file("build/custom/server/page.js.nft.json", JSON.stringify({ files: [] }));
  process.env.TISTORY_E2E_DIST_DIR = "build/custom";
  assert.deepEqual(verifyTraces(f.root).failures, []);
  assert.deepEqual(verifyTraces(f.root, f.dist).failures, []);
});

it("fails closed on empty builds, malformed manifests, missing files and invalid references", (t) => {
  const f = fixture(t);
  assert.ok(f.check().failures.includes("No trace manifests found."));
  f.file(`${f.distName}/next-server.js.nft.json`, '{"DO_NOT_PRINT_SECRET_CONTENTS":');
  f.file(`${f.distName}/server/invalid.js.nft.json`, JSON.stringify({ files: [null, 1, "", "/absolute", "bad\u0000path"] }));
  f.manifest("server/missing.js.nft.json", ["src/lib/missing.ts"]);
  const result = f.check();
  assert.equal(result.manifestCount, 3);
  assert.equal(result.failures.length, 7);
  assert.ok(!JSON.stringify(result).includes("DO_NOT_PRINT_SECRET_CONTENTS"));
});

it("has no import-time CLI effects and exits nonzero for an invalid dist argument", (t) => {
  const f = fixture(t);
  const script = fileURLToPath(new URL("../scripts/verify-traces.ts", import.meta.url));
  const imported = spawnSync(process.execPath, ["--import", "tsx", "--eval", `require(${JSON.stringify(script)});`], {
    encoding: "utf8", env: { ...process.env, TISTORY_E2E_DIST_DIR: "missing-build" },
  });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, "");
  assert.equal(imported.stderr, "");
  const cli = spawnSync(process.execPath, ["--import", "tsx", script, f.dist], { encoding: "utf8" });
  assert.equal(cli.status, 1);
  assert.match(cli.stdout, /0 manifests/);
  assert.match(cli.stderr, /Invalid dist directory/);
});

it("does not read symlinked manifests or silently skip symlinked route directories", (t) => {
  const f = fixture(t);
  const target = f.file("data/credentials.json", "DO_NOT_PRINT_SECRET_CONTENTS");
  fs.symlinkSync(target, path.join(f.dist, "next-server.js.nft.json"));
  fs.symlinkSync(path.dirname(target), path.join(f.dist, "server/linked"), "dir");
  f.manifest("server/page.js.nft.json", []);
  const result = f.check();
  assert.equal(result.failures.length, 2);
  assert.match(result.failures[0], /symlinked trace manifest/);
  assert.match(result.failures[1], /unapproved symlink/);
  assert.ok(!JSON.stringify(result).includes("DO_NOT_PRINT_SECRET_CONTENTS"));
});
