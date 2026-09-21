import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it, mock } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-session-verify-"));
process.env.TISTORY_DATA_DIR = tmpDir;
process.env.TISTORY_BLOG_URL = "https://example.tistory.com";

let sessionMod: typeof import("../src/lib/tistory-session");
let dbMod: typeof import("../src/lib/db");

function writeSession(cookies: { name: string; value: string; domain: string }[]): void {
  fs.writeFileSync(path.join(tmpDir, "tistory-session.json"), JSON.stringify({ cookies }));
}

function removeSession(): void {
  fs.rmSync(path.join(tmpDir, "tistory-session.json"), { force: true });
}

before(async () => {
  dbMod = await import("../src/lib/db");
  sessionMod = await import("../src/lib/tistory-session");
});

beforeEach(() => {
  removeSession();
  mock.restoreAll();
});

after(() => {
  mock.restoreAll();
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("tistory session verification", () => {
  it("treats a 200 from the admin page as a valid session", async () => {
    writeSession([{ name: "TSSESSION", value: "abc", domain: ".tistory.com" }]);
    mock.method(globalThis, "fetch", async () => new Response("ok", { status: 200 }));
    const result = await sessionMod.verifyTistorySession();
    assert.equal(result.ok, true);
    assert.equal(result.reason, "valid");
    assert.ok(result.checkedAt);
  });

  it("treats a login redirect as expired", async () => {
    writeSession([{ name: "TSSESSION", value: "abc", domain: ".tistory.com" }]);
    mock.method(globalThis, "fetch", async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://www.tistory.com/auth/login?redirectUrl=x" },
      })
    );
    const result = await sessionMod.verifyTistorySession();
    assert.equal(result.ok, false);
    assert.equal(result.reason, "expired");
  });

  it("does not call a network failure 'expired'", async () => {
    // 이걸 만료로 단정하면 멀쩡한 세션에 재로그인을 안내하게 된다(2026-07-31 사고).
    writeSession([{ name: "TSSESSION", value: "abc", domain: ".tistory.com" }]);
    mock.method(globalThis, "fetch", async () => {
      throw new Error("fetch failed");
    });
    const result = await sessionMod.verifyTistorySession();
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unknown");
    assert.match(result.detail, /fetch failed/);
  });

  it("does not attempt automatic login when the session check is inconclusive", async () => {
    writeSession([{ name: "TSSESSION", value: "abc", domain: ".tistory.com" }]);
    const fetchMock = mock.method(globalThis, "fetch", async () => { throw new Error("offline"); });
    const gate = await import("../src/lib/ensure-tistory-session");
    gate.resetSessionVerifyCache();
    const steps: string[] = [];
    const result = await gate.ensureTistorySession({ force: true, onStep: (step) => steps.push(step) });
    assert.equal(result.ok, false);
    assert.equal(result.reloggedIn, false);
    assert.match(result.message, /inconclusive; automatic login skipped/);
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.equal(steps.length, 1);
  });

  it("does not call an unexpected status 'expired'", async () => {
    writeSession([{ name: "TSSESSION", value: "abc", domain: ".tistory.com" }]);
    mock.method(globalThis, "fetch", async () => new Response("busy", { status: 503 }));
    const result = await sessionMod.verifyTistorySession();
    assert.equal(result.reason, "unknown");
    assert.match(result.detail, /503/);
  });

  it("distinguishes a missing session file from an expired one", async () => {
    const missing = await sessionMod.verifyTistorySession();
    assert.equal(missing.reason, "no_file");

    // 파일은 있으나 블로그 호스트 쿠키가 하나도 없으면 쓸 수 없는 세션이다.
    writeSession([{ name: "other", value: "x", domain: ".example.com" }]);
    const useless = await sessionMod.verifyTistorySession();
    assert.equal(useless.reason, "expired");
  });

  it("builds a cookie header only from cookies valid for the blog host", () => {
    writeSession([
      { name: "A", value: "1", domain: ".tistory.com" },
      { name: "B", value: "2", domain: "example.tistory.com" },
      { name: "C", value: "3", domain: ".kakao.com" },
    ]);
    const header = sessionMod.sessionCookieHeader();
    assert.equal(header, "A=1; B=2");
  });

  it("verifies without launching a browser", async () => {
    // 브라우저를 띄우면 느려서 화면에 상시 노출할 수 없다 — fetch 한 번으로 끝나야 한다.
    writeSession([{ name: "TSSESSION", value: "abc", domain: ".tistory.com" }]);
    let calls = 0;
    mock.method(globalThis, "fetch", async () => {
      calls += 1;
      return new Response("ok", { status: 200 });
    });
    await sessionMod.verifyTistorySession();
    assert.equal(calls, 1);
  });
});
