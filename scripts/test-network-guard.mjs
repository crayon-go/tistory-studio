// Test-server preload. No provider credentials; only loopback and build fonts.
import fs from "node:fs";
import net from "node:net";
import tls from "node:tls";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { syncBuiltinESMExports } from "node:module";

// Next's CommonJS and ESM loaders must both see only the empty test env folder.
// Test mode alone would still read .env, .env.test and .env.test.local.
if (process.env.TISTORY_TEST_ENV_DIR) {
  const environment = path.resolve(process.env.TISTORY_TEST_ENV_DIR);
  const readFileSync = fs.readFileSync;
  fs.readFileSync = function(file, ...args) {
    const filename = file instanceof URL ? fileURLToPath(file) : Buffer.isBuffer(file) ? file.toString() : file;
    if (typeof filename === "string" && /^\.env(?:\.|$)/.test(path.basename(filename)) &&
        path.dirname(path.resolve(filename)) !== environment) {
      throw Object.assign(new Error("Project dotenv files are disabled in tests"), { code: "ENOENT" });
    }
    return readFileSync.call(this, file, ...args);
  };
}
const allowed = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "fonts.googleapis.com", "fonts.gstatic.com"]);
function check(host) {
  if (allowed.has(String(host).toLowerCase())) return;
  if (process.env.TISTORY_TEST_NETWORK_LOG) fs.appendFileSync(process.env.TISTORY_TEST_NETWORK_LOG,
    JSON.stringify({ host: /^[a-z0-9.:[\]-]+$/i.test(String(host)) ? String(host) : "redacted" }) + "\n");
  throw new Error("Test server blocked an outbound service request");
}
const originalFetch = globalThis.fetch;
globalThis.fetch = function(input, init) {
  const url = new URL(input instanceof Request ? input.url : input);
  // Next dev checks its own release version at startup; keep that probe offline.
  if (url.href === "https://registry.npmjs.org/-/package/next/dist-tags" &&
      (init?.method ?? (input instanceof Request ? input.method : "GET")) === "GET") {
    return Promise.resolve(new Response(null, { status: 503 }));
  }
  check(url.hostname);
  return originalFetch.call(this, input, init);
};
for (const mod of [http, https]) {
  for (const method of ["request", "get"]) {
    const original = mod[method];
    mod[method] = function(input, ...rest) {
      const options = typeof input === "string" || input instanceof URL ? new URL(input) : input;
      check(options?.hostname ?? options?.host ?? "localhost");
      return original.call(this, input, ...rest);
    };
  }
}
for (const [object, name] of [[net.Socket.prototype, "connect"], [tls, "connect"]]) {
  const original = object[name];
  object[name] = function(...args) {
    let normalized = args;
    while (Array.isArray(normalized[0])) normalized = normalized[0];
    const options = normalized[0];
    // tsx/Next use local Unix pipes. Numeric ports without hosts use localhost.
    if (typeof options === "object") {
      if (!options.path) check(options.host ?? options.hostname ?? "localhost");
    } else if (typeof options === "number" || (typeof options === "string" && Number.isFinite(Number(options)))) {
      check(typeof normalized[1] === "string" ? normalized[1] : "localhost");
    }
    return original.apply(this, args);
  };
}
syncBuiltinESMExports();
