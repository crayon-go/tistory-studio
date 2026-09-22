import assert from "node:assert/strict";
import { after, test } from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isolatedTestEnv } from "../scripts/test-env.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-test-env-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

test("test environments drop credentials, injection flags, and operational path overrides", () => {
  const env = isolatedTestEnv(root, {
    PATH: "/test/bin", HOME: "/private/home", NODE_OPTIONS: "--require=private.cjs",
    TISTORY_DATA_DIR: "/private/data", TISTORY_BACKUP_DIR: "/private/backups",
    AZURE_OPENAI_API_KEY: "synthetic", AWS_BEARER_TOKEN_BEDROCK: "synthetic",
    TISTORY_BLOG_URL: "https://private.invalid", PRIVATE_SENTINEL: "synthetic",
  });
  assert.equal(env.PATH, "/test/bin");
  assert.equal(env.HOME, path.join(root, "home"));
  assert.equal(env.NODE_ENV, "test");
  assert.equal(env.TISTORY_DATA_DIR, root);
  assert.equal(env.TISTORY_BACKUP_DIR, "");
  for (const key of ["NODE_OPTIONS", "AWS_BEARER_TOKEN_BEDROCK", "AZURE_OPENAI_API_KEY", "TISTORY_BLOG_URL", "PRIVATE_SENTINEL"]) {
    assert.equal((env as NodeJS.ProcessEnv)[key], undefined);
  }
});

test("Next dotenv loading is redirected away from every project environment file", () => {
  fs.mkdirSync(path.join(root, "environment"));
  for (const filename of [".env", ".env.local", ".env.development", ".env.test", ".env.test.local"]) {
    fs.writeFileSync(path.join(root, filename), "PRIVATE_SENTINEL=synthetic\n");
  }
  const preload = pathToFileURL(path.resolve("scripts/test-network-guard.mjs")).href;
  const result = spawnSync(process.execPath, ["--import", preload, "-e", `
    const assert = require('node:assert/strict');
    require('@next/env').loadEnvConfig(${JSON.stringify(root)}, true);
    assert.equal(process.env.PRIVATE_SENTINEL, undefined);
    import('@next/env').then(module => {
      module.default.loadEnvConfig(${JSON.stringify(root)}, true, console, true);
      assert.equal(process.env.PRIVATE_SENTINEL, undefined);
    });
  `], { env: isolatedTestEnv(root), encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
});

test("server network guard blocks service transports and still permits local requests", () => {
  const log = path.join(root, "blocked-network.log");
  const preload = pathToFileURL(path.resolve("scripts/test-network-guard.mjs")).href;
  const result = spawnSync(process.execPath, ["--import", preload, "-e", `
    const assert = require('node:assert/strict');
    const http = require('node:http');
    assert.throws(() => fetch('https://provider.invalid/test'), /blocked an outbound/);
    assert.throws(() => require('node:https').get('https://provider.invalid/test'), /blocked an outbound/);
    assert.throws(() => require('node:net').connect({ host: 'provider.invalid', port: 443 }), /blocked an outbound/);
    assert.throws(() => new (require('node:net').Socket)().connect(443, 'provider.invalid'), /blocked an outbound/);
    assert.throws(() => new (require('node:net').Socket)().connect('443', 'provider.invalid'), /blocked an outbound/);
    const server = http.createServer((req, res) => res.end('local-only'));
    server.listen(0, '127.0.0.1', async () => {
      try {
        assert.equal((await fetch('https://registry.npmjs.org/-/package/next/dist-tags')).status, 503);
        assert.equal(await fetch('http://127.0.0.1:' + server.address().port).then(r => r.text()), 'local-only');
      }
      catch (error) { process.exitCode = 1; }
      finally { server.close(); }
    });
  `], { env: { ...isolatedTestEnv(root), TISTORY_TEST_NETWORK_LOG: log }, encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)), Array.from({ length: 5 }, () => ({ host: "provider.invalid" })));
});
