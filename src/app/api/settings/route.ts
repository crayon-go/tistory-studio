import { NextResponse } from "next/server";
import {
  ADSENSE_IN_ARTICLE_SLOT_KEY,
  DAILY_PUBLISH_COUNT_KEY,
  EXCLUDE_WEEKENDS_KEY,
  MAX_DAILY_PUBLISH_COUNT,
  MIN_DAILY_PUBLISH_COUNT,
  PUBLISH_MODE_KEY,
  getAdsenseConfig,
  getDailyPublishCount,
  getPublishMode,
  getScheduleExcludeWeekends,
  getSetting,
  db,
  setSetting,
} from "@/lib/db";
import {
  apiError,
  firstUnknownField,
  isIntegerInRange,
  isNullableString,
  readJsonObject,
} from "@/lib/api-validation";

const SETTING_FIELDS = [
  "dailyPublishCount",
  "publishMode",
  "excludeWeekends",
  "adsenseInArticleSlot",
] as const;

function settingsView() {
  return {
    dailyPublishCount: getDailyPublishCount(),
    publishMode: getPublishMode(),
    excludeWeekends: getScheduleExcludeWeekends(),
    adsenseInArticleSlot: getSetting(ADSENSE_IN_ARTICLE_SLOT_KEY),
    adsenseEnabled: getAdsenseConfig() !== null,
  };
}

export async function GET() {
  return NextResponse.json(settingsView());
}

export async function PUT(req: Request) {
  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const unknown = firstUnknownField(body, SETTING_FIELDS);
  if (unknown) return apiError(400, "unknown_field", `Unsupported field: ${unknown}.`, unknown);
  if (Object.keys(body).length === 0) {
    return apiError(400, "empty_update", "At least one setting is required.");
  }

  let dailyPublishCount: number | undefined;
  if (body.dailyPublishCount !== undefined) {
    if (!isIntegerInRange(body.dailyPublishCount, MIN_DAILY_PUBLISH_COUNT, MAX_DAILY_PUBLISH_COUNT)) {
      return apiError(
        400,
        "invalid_setting",
        `dailyPublishCount must be an integer between ${MIN_DAILY_PUBLISH_COUNT} and ${MAX_DAILY_PUBLISH_COUNT}.`,
        "dailyPublishCount"
      );
    }
    dailyPublishCount = body.dailyPublishCount;
  }
  let publishMode: string | undefined;
  if (body.publishMode !== undefined) {
    if (body.publishMode !== "publish" && body.publishMode !== "draft") {
      return apiError(
        400,
        "invalid_setting",
        "publishMode must be publish or draft.",
        "publishMode"
      );
    }
    publishMode = body.publishMode;
  }
  let excludeWeekends: boolean | undefined;
  if (body.excludeWeekends !== undefined && typeof body.excludeWeekends !== "boolean") {
    return apiError(
      400,
      "invalid_setting",
      "excludeWeekends must be a boolean.",
      "excludeWeekends"
    );
  }
  if (typeof body.excludeWeekends === "boolean") excludeWeekends = body.excludeWeekends;
  let adsenseInArticleSlot: string | undefined;
  if (body.adsenseInArticleSlot !== undefined) {
    if (!isNullableString(body.adsenseInArticleSlot)) {
      return apiError(
        400,
        "invalid_setting",
        "adsenseInArticleSlot must be a string or null.",
        "adsenseInArticleSlot"
      );
    }
    const slot = (body.adsenseInArticleSlot ?? "").trim();
    if (slot && !/^\d{6,12}$/.test(slot)) {
      return apiError(
        400,
        "invalid_setting",
        "adsenseInArticleSlot must be a 6 to 12 digit numeric slot id.",
        "adsenseInArticleSlot"
      );
    }
    adsenseInArticleSlot = slot;
  }

  db().transaction(() => {
    if (dailyPublishCount !== undefined) {
      setSetting(DAILY_PUBLISH_COUNT_KEY, String(dailyPublishCount));
    }
    if (publishMode !== undefined) {
      setSetting(PUBLISH_MODE_KEY, publishMode);
    }
    if (excludeWeekends !== undefined) {
      setSetting(EXCLUDE_WEEKENDS_KEY, excludeWeekends ? "1" : "0");
    }
    if (adsenseInArticleSlot !== undefined) {
      setSetting(ADSENSE_IN_ARTICLE_SLOT_KEY, adsenseInArticleSlot);
    }
  })();
  return NextResponse.json(settingsView());
}
