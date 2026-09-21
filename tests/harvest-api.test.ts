import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-harvest-api-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let harvest: typeof import("../src/lib/harvest");
let configRoute: typeof import("../src/app/api/harvest/route");
let dailyRoute: typeof import("../src/app/api/harvest/daily/route");
let startRoute: typeof import("../src/app/api/harvest/start/route");
let draftRoute: typeof import("../src/app/api/draft/[topicId]/route");

before(async () => {
  dbMod = await import("../src/lib/db");
  harvest = await import("../src/lib/harvest");
  configRoute = await import("../src/app/api/harvest/route");
  dailyRoute = await import("../src/app/api/harvest/daily/route");
  startRoute = await import("../src/app/api/harvest/start/route");
  draftRoute = await import("../src/app/api/draft/[topicId]/route");
});

beforeEach(() => {
  dbMod.db().exec("DELETE FROM harvest_revenue; DELETE FROM settings;");
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function req(url: string, method: string, body: unknown) {
  return new Request(`http://localhost${url}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("harvest API", () => {
  describe("PUT /api/harvest (config)", () => {
    it("stores the FX rate, kill multiple, and harvest mode", async () => {
      const res = await configRoute.PUT(
        req("/api/harvest", "PUT", { fx: 1380, killMultiple: 8, harvestMode: true })
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as { fx: number; killMultiple: number; harvestMode: boolean };
      assert.deepEqual(body.fx, 1380);
      assert.equal(body.killMultiple, 8);
      assert.equal(body.harvestMode, true);
      assert.equal(dbMod.getHarvestMode(), true);
    });

    it("rejects a non-positive FX rate and unknown fields", async () => {
      const bad = await configRoute.PUT(req("/api/harvest", "PUT", { fx: 0 }));
      assert.equal(bad.status, 400);
      assert.equal((await bad.json() as { field: string }).field, "fx");

      const unknown = await configRoute.PUT(req("/api/harvest", "PUT", { nope: 1 }));
      assert.equal(unknown.status, 400);
      assert.equal((await unknown.json() as { error: string }).error, "unknown_field");
    });
  });

  describe("PUT /api/harvest/daily", () => {
    it("records a day and leaves untouched fields alone", async () => {
      harvest.upsertHarvestDay({ date: "2026-08-20", clicks: 90 });

      const res = await dailyRoute.PUT(
        req("/api/harvest/daily", "PUT", { date: "2026-08-20", adsenseUsd: 0.18 })
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as { day: { clicks: number; adsenseUsd: number } };
      assert.equal(body.day.clicks, 90, "GSC가 채운 클릭이 수익 입력에 지워지면 안 됨");
      assert.equal(body.day.adsenseUsd, 0.18);
    });

    it("rejects a malformed date and negative revenue", async () => {
      const badDate = await dailyRoute.PUT(req("/api/harvest/daily", "PUT", { date: "8/20" }));
      assert.equal(badDate.status, 400);
      assert.equal((await badDate.json() as { field: string }).field, "date");

      const negative = await dailyRoute.PUT(
        req("/api/harvest/daily", "PUT", { date: "2026-08-20", adsenseUsd: -1 })
      );
      assert.equal(negative.status, 400);
      assert.equal((await negative.json() as { field: string }).field, "adsenseUsd");
    });
  });

  describe("POST /api/harvest/start", () => {
    it("fixes the baseline and locks spending in one step", async () => {
      const res = await startRoute.POST(
        req("/api/harvest/start", "POST", {
          adsenseUsdPerDay: 0.15,
          clicksPerDay: 100,
          startedAt: "2026-08-21",
          fx: 1400,
        })
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        baseline: { sessionValueKrw: number; startedAt: string };
        harvestMode: boolean;
      };
      assert.equal(body.baseline.sessionValueKrw, 2.1);
      assert.equal(body.baseline.startedAt, "2026-08-21");
      // 실험의 전제(새 글 만들지 않기)가 스위치로 같이 잠겨야 한다.
      assert.equal(body.harvestMode, true);
      assert.equal(dbMod.getHarvestMode(), true);
    });

    it("requires the recent AdSense average — the baseline is meaningless without it", async () => {
      const res = await startRoute.POST(req("/api/harvest/start", "POST", { clicksPerDay: 100 }));
      assert.equal(res.status, 400);
      assert.equal((await res.json() as { field: string }).field, "adsenseUsdPerDay");
    });
  });

  describe("harvest mode guard", () => {
    it("blocks draft generation with a 409 while the experiment runs", async () => {
      dbMod.setSetting(dbMod.HARVEST_MODE_KEY, "1");
      const res = await draftRoute.POST(new Request("http://localhost/api/draft/1", { method: "POST" }), {
        params: Promise.resolve({ topicId: "1" }),
      });
      assert.equal(res.status, 409);
      const body = (await res.json()) as { error: string };
      assert.equal(body.error, "harvest_mode");
    });
  });
});
