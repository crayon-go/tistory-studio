import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NextRequest } from "next/server";
import { proxy } from "../src/proxy";

describe("API origin guard", () => {
  it("allows local mutation requests", () => {
    for (const origin of ["http://localhost:3100", "http://127.0.0.1:43127"]) {
      const response = proxy(
        new NextRequest(`${origin}/api/topics`, {
          method: "POST",
          headers: { origin },
        })
      );

      assert.equal(response.status, 200);
    }
  });

  it("rejects cross-origin and origin-less mutation requests", () => {
    for (const origin of [
      "https://example.com",
      "http://localhost:3101",
      "http://127.0.0.1:3101",
      "not a URL",
      null,
    ]) {
      const headers = origin ? { origin } : undefined;
      const response = proxy(
        new NextRequest("http://localhost:3100/api/topics", {
          method: "POST",
          headers,
        })
      );

      assert.equal(response.status, 403);
    }
  });

  it("rejects mutations to a non-loopback request host", () => {
    const response = proxy(
      new NextRequest("https://studio.example.com/api/topics", {
        method: "POST",
        headers: { origin: "https://studio.example.com" },
      })
    );

    assert.equal(response.status, 403);
  });

  it("does not require an origin for read requests", () => {
    const response = proxy(
      new NextRequest("http://localhost:3100/api/topics", { method: "GET" })
    );

    assert.equal(response.status, 200);
  });
});
