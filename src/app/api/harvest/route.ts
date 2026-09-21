import { NextResponse } from "next/server";
import { HARVEST_MODE_KEY, db, getAdsenseConfig, getHarvestMode, setSetting } from "@/lib/db";
import { daysAgo, getCached, isAuthorized, queryGsc, setCached } from "@/lib/gsc";
import {
  EXPERIMENT_WINDOW_DAYS,
  HARVEST_FX_KEY,
  HARVEST_KILL_MULTIPLE_KEY,
  ROLLING_WINDOW_DAYS,
  experimentDays,
  getFx,
  getHarvestBaseline,
  getKillMultiple,
  harvestVerdict,
  listHarvestDays,
  rollingSessionValueKrw,
  selectHarvestTargets,
  todaySeoul,
} from "@/lib/harvest";
import { syncHarvestClicksFromGsc } from "@/lib/harvest-gsc";
import { apiError, firstUnknownField, readJsonObject } from "@/lib/api-validation";

export const maxDuration = 60;

const CONFIG_FIELDS = ["harvestMode", "fx", "killMultiple"] as const;

// GSC 클릭은 자동으로 채운다(syncHarvestClicksFromGsc) — 사람이 적어야 하는 건
// 애드센스 수익 한 칸뿐이어야 2주 동안 기록이 끊기지 않는다.
const PAGES_CACHE_HOURS = 12;

async function loadTargets() {
  const startDate = daysAgo(30);
  const endDate = daysAgo(2);
  const cacheKey = `harvest_pages_${startDate}_${endDate}`;
  let pages = getCached<
    { page: string; clicks: number; impressions: number; ctr: number; position: number }[]
  >(cacheKey, PAGES_CACHE_HOURS);
  if (!pages) {
    if (!isAuthorized()) return { targets: [], error: "GSC OAuth 미연결" };
    try {
      const raw = await queryGsc({ startDate, endDate, dimensions: ["page"], rowLimit: 200 });
      pages = raw.map((r) => ({
        page: r.keys[0] ?? "",
        clicks: r.clicks,
        impressions: r.impressions,
        ctr: r.ctr,
        position: r.position,
      }));
      setCached(cacheKey, pages);
    } catch (e) {
      return { targets: [], error: e instanceof Error ? e.message : "GSC 조회 실패" };
    }
  }
  return { targets: selectHarvestTargets(pages), error: null };
}

export async function GET() {
  const sync = await syncHarvestClicksFromGsc();
  const { targets, error: targetsError } = await loadTargets();

  const fx = getFx();
  const killMultiple = getKillMultiple();
  const baseline = getHarvestBaseline();
  const days = listHarvestDays(60);
  const today = todaySeoul();

  return NextResponse.json({
    today,
    fx,
    killMultiple,
    harvestMode: getHarvestMode(),
    adsenseConfigured: getAdsenseConfig() !== null,
    baseline,
    verdict: harvestVerdict({ baseline, days, fx, killMultiple, today }),
    rolling: rollingSessionValueKrw(experimentDays(days, baseline), fx),
    rollingWindowDays: ROLLING_WINDOW_DAYS,
    experimentWindowDays: EXPERIMENT_WINDOW_DAYS,
    days,
    targets,
    warnings: [sync.error, targetsError].filter((w): w is string => Boolean(w)),
  });
}

export async function PUT(req: Request) {
  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const unknown = firstUnknownField(body, CONFIG_FIELDS);
  if (unknown) return apiError(400, "unknown_field", `Unsupported field: ${unknown}.`, unknown);
  if (Object.keys(body).length === 0) {
    return apiError(400, "empty_update", "At least one field is required.");
  }

  if (body.harvestMode !== undefined && typeof body.harvestMode !== "boolean") {
    return apiError(400, "invalid_setting", "harvestMode must be a boolean.", "harvestMode");
  }
  if (
    body.fx !== undefined &&
    (typeof body.fx !== "number" || !Number.isFinite(body.fx) || body.fx <= 0)
  ) {
    return apiError(400, "invalid_setting", "fx must be a positive number.", "fx");
  }
  if (
    body.killMultiple !== undefined &&
    (typeof body.killMultiple !== "number" ||
      !Number.isFinite(body.killMultiple) ||
      body.killMultiple <= 0)
  ) {
    return apiError(400, "invalid_setting", "killMultiple must be a positive number.", "killMultiple");
  }

  db().transaction(() => {
    if (typeof body.harvestMode === "boolean") {
      setSetting(HARVEST_MODE_KEY, body.harvestMode ? "1" : "0");
    }
    if (typeof body.fx === "number") setSetting(HARVEST_FX_KEY, String(body.fx));
    if (typeof body.killMultiple === "number") {
      setSetting(HARVEST_KILL_MULTIPLE_KEY, String(body.killMultiple));
    }
  })();

  const fx = getFx();
  const killMultiple = getKillMultiple();
  const baseline = getHarvestBaseline();
  const days = listHarvestDays(60);
  const today = todaySeoul();
  return NextResponse.json({
    fx,
    killMultiple,
    harvestMode: getHarvestMode(),
    baseline,
    verdict: harvestVerdict({ baseline, days, fx, killMultiple, today }),
  });
}
