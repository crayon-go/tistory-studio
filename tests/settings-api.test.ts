import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-settings-api-"));
const originalDataDir = process.env.TISTORY_DATA_DIR;
const originalClientId = process.env.ADSENSE_CLIENT_ID;
process.env.TISTORY_DATA_DIR = tmpDir;
// Use a synthetic publisher, never the local environment's account.
process.env.ADSENSE_CLIENT_ID = "ca-pub-0000000000000000";

let dbMod: typeof import("../src/lib/db");
let settingsRoute: typeof import("../src/app/api/settings/route");

before(async () => {
  dbMod = await import("../src/lib/db");
  settingsRoute = await import("../src/app/api/settings/route");
});

beforeEach(() => dbMod.db().exec("DELETE FROM settings;"));

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.TISTORY_DATA_DIR;
  else process.env.TISTORY_DATA_DIR = originalDataDir;
  if (originalClientId === undefined) delete process.env.ADSENSE_CLIENT_ID;
  else process.env.ADSENSE_CLIENT_ID = originalClientId;
});

describe("settings API validation", () => {
  it("updates strictly typed settings atomically", async () => {
    const response = await settingsRoute.PUT(request(JSON.stringify({
      dailyPublishCount: 4,
      excludeWeekends: true,
      adsenseInArticleSlot: "123456",
    })));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      dailyPublishCount: 4,
      publishMode: "publish",
      excludeWeekends: true,
      adsenseClientId: "ca-pub-0000000000000000",
      adsenseInArticleSlot: "123456",
      adsenseEnabled: true,
    });
  });

  it("switches the publish mode and rejects an unknown mode", async () => {
    const saved = await settingsRoute.PUT(request(JSON.stringify({ publishMode: "draft" })));
    assert.equal(saved.status, 200);
    assert.equal((await saved.json() as { publishMode: string }).publishMode, "draft");
    assert.equal(dbMod.getPublishMode(), "draft");

    const invalid = await settingsRoute.PUT(request(JSON.stringify({ publishMode: "manual" })));
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), {
      error: "invalid_setting",
      message: "publishMode must be publish or draft.",
      field: "publishMode",
    });
    assert.equal(dbMod.getPublishMode(), "draft");
  });

  it("rejects malformed JSON, coercion, and unknown fields", async () => {
    const malformed = await settingsRoute.PUT(request("{"));
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json() as { error: string }).error, "invalid_json");

    const coerced = await settingsRoute.PUT(request(JSON.stringify({ dailyPublishCount: "4" })));
    assert.equal(coerced.status, 400);
    assert.deepEqual(await coerced.json(), {
      error: "invalid_setting",
      message: "dailyPublishCount must be an integer between 1 and 5.",
      field: "dailyPublishCount",
    });

    const unknown = await settingsRoute.PUT(request(JSON.stringify({ extra: true })));
    assert.equal(unknown.status, 400);
    assert.equal((await unknown.json() as { error: string }).error, "unknown_field");
  });

  it("does not partially write when a later setting is invalid", async () => {
    dbMod.setSetting(dbMod.DAILY_PUBLISH_COUNT_KEY, "2");
    dbMod.setSetting(dbMod.ADSENSE_IN_ARTICLE_SLOT_KEY, "123456");
    const response = await settingsRoute.PUT(request(JSON.stringify({
      dailyPublishCount: 5,
      adsenseInArticleSlot: "invalid",
    })));
    assert.equal(response.status, 400);
    assert.equal(dbMod.getDailyPublishCount(), 2);
    assert.equal(dbMod.getSetting(dbMod.ADSENSE_IN_ARTICLE_SLOT_KEY), "123456");
  });

  it("GET exposes the effective publisher even without a slot and does not write overrides", async () => {
    const response = await settingsRoute.GET();
    assert.equal(response.status, 200);
    const settings = await response.json();
    assert.equal(settings.adsenseClientId, dbMod.DEFAULT_ADSENSE_CLIENT);
    assert.equal(settings.adsenseInArticleSlot, null);
    assert.equal(settings.adsenseEnabled, false);
    assert.equal(dbMod.getSetting(dbMod.ADSENSE_CLIENT_KEY), null);

    dbMod.setSetting(dbMod.ADSENSE_CLIENT_KEY, "ca-pub-1111111111111111");
    dbMod.setSetting(dbMod.ADSENSE_IN_ARTICLE_SLOT_KEY, "654321");
    const stored = await (await settingsRoute.GET()).json();
    assert.equal(stored.adsenseClientId, "ca-pub-1111111111111111");
    assert.equal(stored.adsenseInArticleSlot, "654321");
    assert.equal(stored.adsenseEnabled, true);
  });

  it("saves a complete publisher/slot pair without claiming ownership validation", async () => {
    const response = await settingsRoute.PUT(request(JSON.stringify({
      adsenseClientId: "ca-pub-1111111111111111",
      adsenseInArticleSlot: "000001234567",
    })));
    assert.equal(response.status, 200);
    assert.deepEqual(dbMod.getAdsenseConfig(), {
      clientId: "ca-pub-1111111111111111",
      slotId: "000001234567",
    });
    const settings = await response.json();
    assert.equal(settings.adsenseClientId, "ca-pub-1111111111111111");
    assert.equal(settings.adsenseInArticleSlot, "000001234567");
  });

  it("rejects invalid publisher formats and types without changing either setting", async () => {
    dbMod.setSetting(dbMod.ADSENSE_CLIENT_KEY, "ca-pub-1111111111111111");
    dbMod.setSetting(dbMod.ADSENSE_IN_ARTICLE_SLOT_KEY, "123456");
    for (const adsenseClientId of [
      "pub-2222222222222222", "ca-pub-222222222222222", "ca-pub-22222222222222222",
      "ca-pub-222222222222222x", "CA-PUB-2222222222222222", 123, false, {}, [],
    ]) {
      const response = await settingsRoute.PUT(request(JSON.stringify({
        dailyPublishCount: 5, adsenseClientId, adsenseInArticleSlot: "654321",
      })));
      assert.equal(response.status, 400, JSON.stringify(adsenseClientId));
      assert.equal((await response.json()).field, "adsenseClientId");
      assert.equal(dbMod.getDailyPublishCount(), dbMod.DEFAULT_DAILY_PUBLISH_COUNT);
      assert.deepEqual(dbMod.getAdsenseConfig(), { clientId: "ca-pub-1111111111111111", slotId: "123456" });
    }
  });

  it("requires an explicit paired slot and rejects half-blank or invalid pairs atomically", async () => {
    dbMod.setSetting(dbMod.ADSENSE_CLIENT_KEY, "ca-pub-1111111111111111");
    dbMod.setSetting(dbMod.ADSENSE_IN_ARTICLE_SLOT_KEY, "123456");
    for (const pair of [
      { adsenseClientId: "ca-pub-2222222222222222" },
      { adsenseClientId: "ca-pub-1111111111111111" },
      { adsenseClientId: "" },
      { adsenseClientId: null },
      { adsenseClientId: "ca-pub-2222222222222222", adsenseInArticleSlot: "" },
      { adsenseClientId: "ca-pub-2222222222222222", adsenseInArticleSlot: null },
      { adsenseClientId: "", adsenseInArticleSlot: "654321" },
      { adsenseClientId: null, adsenseInArticleSlot: "654321" },
      { adsenseClientId: "ca-pub-2222222222222222", adsenseInArticleSlot: "12345" },
      { adsenseClientId: "ca-pub-2222222222222222", adsenseInArticleSlot: "1234567890123" },
      { adsenseClientId: "ca-pub-2222222222222222", adsenseInArticleSlot: 654321 },
    ]) {
      const response = await settingsRoute.PUT(request(JSON.stringify({ dailyPublishCount: 5, ...pair })));
      assert.equal(response.status, 400, JSON.stringify(pair));
      assert.equal(dbMod.getDailyPublishCount(), dbMod.DEFAULT_DAILY_PUBLISH_COUNT);
      assert.deepEqual(dbMod.getAdsenseConfig(), { clientId: "ca-pub-1111111111111111", slotId: "123456" });
    }
  });

  it("stores paired blanks to disable rather than restoring the environment publisher", async () => {
    for (const blank of ["", "   ", null]) {
      dbMod.setSetting(dbMod.ADSENSE_CLIENT_KEY, "ca-pub-1111111111111111");
      dbMod.setSetting(dbMod.ADSENSE_IN_ARTICLE_SLOT_KEY, "123456");
      const response = await settingsRoute.PUT(request(JSON.stringify({
        adsenseClientId: blank, adsenseInArticleSlot: blank,
      })));
      assert.equal(response.status, 200);
      const settings = await response.json();
      assert.equal(settings.adsenseClientId, "");
      assert.equal(settings.adsenseInArticleSlot, "");
      assert.equal(settings.adsenseEnabled, false);
      assert.equal(dbMod.getSetting(dbMod.ADSENSE_CLIENT_KEY), "");
      assert.equal(dbMod.getSetting(dbMod.ADSENSE_IN_ARTICLE_SLOT_KEY), "");
      assert.equal(dbMod.getAdsenseConfig(), null);
      assert.equal((await (await settingsRoute.GET()).json()).adsenseClientId, "");
    }
  });

  it("preserves shipped slot-only updates and clearing without changing the publisher", async () => {
    dbMod.setSetting(dbMod.ADSENSE_CLIENT_KEY, "ca-pub-1111111111111111");
    for (const adsenseInArticleSlot of [" 654321 ", null, ""]) {
      const response = await settingsRoute.PUT(request(JSON.stringify({ adsenseInArticleSlot })));
      assert.equal(response.status, 200);
      assert.equal(dbMod.getSetting(dbMod.ADSENSE_CLIENT_KEY), "ca-pub-1111111111111111");
      assert.equal(dbMod.getSetting(dbMod.ADSENSE_IN_ARTICLE_SLOT_KEY), adsenseInArticleSlot?.trim() ?? "");
    }
  });

  it("rolls back the publisher and other settings if the paired slot write fails", async () => {
    dbMod.setSetting(dbMod.ADSENSE_CLIENT_KEY, "ca-pub-1111111111111111");
    dbMod.setSetting(dbMod.ADSENSE_IN_ARTICLE_SLOT_KEY, "123456");
    dbMod.db().exec(`CREATE TEMP TRIGGER reject_adsense_slot BEFORE INSERT ON settings
      WHEN NEW.key = 'adsense_in_article_slot'
      BEGIN SELECT RAISE(ABORT, 'test slot write failure'); END;`);
    try {
      await assert.rejects(settingsRoute.PUT(request(JSON.stringify({
        dailyPublishCount: 5,
        adsenseClientId: "ca-pub-2222222222222222",
        adsenseInArticleSlot: "654321",
      }))), /test slot write failure/);
      assert.equal(dbMod.getDailyPublishCount(), dbMod.DEFAULT_DAILY_PUBLISH_COUNT);
      assert.deepEqual(dbMod.getAdsenseConfig(), { clientId: "ca-pub-1111111111111111", slotId: "123456" });
    } finally {
      dbMod.db().exec("DROP TRIGGER reject_adsense_slot;");
    }
  });
});

function request(body: string) {
  return new Request("http://localhost/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body,
  });
}
