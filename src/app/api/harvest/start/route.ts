import { NextResponse } from "next/server";
import { HARVEST_MODE_KEY, db, setSetting } from "@/lib/db";
import { daysAgo, isAuthorized, queryGsc } from "@/lib/gsc";
import {
  getFx,
  getKillMultiple,
  harvestVerdict,
  listHarvestDays,
  startHarvestExperiment,
  todaySeoul,
} from "@/lib/harvest";
import { apiError, firstUnknownField, readJsonObject } from "@/lib/api-validation";

export const maxDuration = 60;

const START_FIELDS = ["adsenseUsdPerDay", "clicksPerDay", "startedAt", "fx"] as const;

// baseline 클릭은 직전 28일 실측에서 뽑는다. 실험 시작 전 상태를 고정해야
// "광고를 소급 삽입한 뒤 세션당 가치가 올랐는가"를 나중에 반박할 수 없게 된다.
const BASELINE_DAYS = 28;

export async function POST(req: Request) {
  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const unknown = firstUnknownField(body, START_FIELDS);
  if (unknown) return apiError(400, "unknown_field", `Unsupported field: ${unknown}.`, unknown);

  if (
    typeof body.adsenseUsdPerDay !== "number" ||
    !Number.isFinite(body.adsenseUsdPerDay) ||
    body.adsenseUsdPerDay < 0
  ) {
    return apiError(
      400,
      "invalid_field",
      "adsenseUsdPerDay must be a number >= 0 (최근 애드센스 일평균 수익).",
      "adsenseUsdPerDay"
    );
  }
  if (
    body.startedAt !== undefined &&
    (typeof body.startedAt !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.startedAt))
  ) {
    return apiError(400, "invalid_field", "startedAt must be YYYY-MM-DD.", "startedAt");
  }
  if (
    body.fx !== undefined &&
    (typeof body.fx !== "number" || !Number.isFinite(body.fx) || body.fx <= 0)
  ) {
    return apiError(400, "invalid_field", "fx must be a positive number.", "fx");
  }

  let clicksPerDay: number;
  if (typeof body.clicksPerDay === "number" && body.clicksPerDay > 0) {
    clicksPerDay = body.clicksPerDay;
  } else {
    if (!isAuthorized()) {
      return apiError(
        400,
        "gsc_unauthorized",
        "GSC OAuth가 없으면 baseline 클릭을 실측할 수 없습니다. clicksPerDay를 직접 넣어주세요.",
        "clicksPerDay"
      );
    }
    let rows;
    try {
      rows = await queryGsc({
        startDate: daysAgo(BASELINE_DAYS + 2),
        endDate: daysAgo(2),
        dimensions: ["date"],
        rowLimit: 100,
      });
    } catch (e) {
      return apiError(
        502,
        "gsc_failed",
        e instanceof Error ? e.message : "GSC 조회에 실패했습니다.",
        "clicksPerDay"
      );
    }
    if (rows.length === 0) {
      return apiError(400, "gsc_empty", "GSC에 최근 클릭 데이터가 없습니다.", "clicksPerDay");
    }
    clicksPerDay = rows.reduce((sum, r) => sum + r.clicks, 0) / rows.length;
  }

  const baseline = db().transaction(() => {
    const created = startHarvestExperiment({
      startedAt: (body.startedAt as string | undefined) ?? todaySeoul(),
      clicksPerDay,
      adsenseUsdPerDay: body.adsenseUsdPerDay as number,
      fx: body.fx as number | undefined,
    });
    // 실험의 전제는 "새 글을 만들지 않는다"(= API 비용 0). 의지에 맡기지 않고 같이 잠근다.
    setSetting(HARVEST_MODE_KEY, "1");
    return created;
  })();

  const fx = getFx();
  const days = listHarvestDays(60);
  return NextResponse.json({
    baseline,
    harvestMode: true,
    verdict: harvestVerdict({
      baseline,
      days,
      fx,
      killMultiple: getKillMultiple(),
      today: todaySeoul(),
    }),
  });
}
