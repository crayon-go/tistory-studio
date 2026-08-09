import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-settings-api-"));
process.env.TISTORY_DATA_DIR = tmpDir;
// adsenseEnabled는 퍼블리셔 ID와 슬롯 ID가 모두 있을 때만 true다.
// 퍼블리셔 ID는 계정 식별자라 코드 기본값이 없고 환경변수로만 들어온다.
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
});

function request(body: string) {
  return new Request("http://localhost/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body,
  });
}
