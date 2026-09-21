// 수확 실험 — 하루치 애드센스 수익을 한 줄로 기록하고 현재 판정을 출력한다.
//
// 웹 대시보드(/harvest)와 같은 DB를 쓰지만 스튜디오를 띄우지 않아도 된다.
// 실험 기간에는 서버를 내려둔 채 하루 1분만 쓰기 때문에, 입력 경로가 웹뿐이면
// 기록이 끊긴다 — 기록이 끊기면 2주 뒤 판정이 불가능해진다.
//
// 실행:
//   npx tsx scripts/harvest-day.ts 0.18                  # 어제(KST) 수익 $0.18 기록
//   npx tsx scripts/harvest-day.ts 0.18 --date=2026-08-22
//   npx tsx scripts/harvest-day.ts 0.18 --affiliate=3000 --note="자동 광고 ON"
//   npx tsx scripts/harvest-day.ts                       # 기록 없이 현황·판정만 출력
//
// 날짜 기본값이 '어제'인 이유: 애드센스 콘솔의 당일 수치는 확정 전이라 아침에
// 어제 숫자를 적는 게 실무 리듬에 맞다.

import "../envConfig";

import {
  EXPERIMENT_WINDOW_DAYS,
  ROLLING_WINDOW_DAYS,
  experimentDays,
  getFx,
  getHarvestBaseline,
  getKillMultiple,
  harvestVerdict,
  listHarvestDays,
  rollingSessionValueKrw,
  sessionValueKrw,
  todaySeoul,
  upsertHarvestDay,
} from "../src/lib/harvest";
import { syncHarvestClicksFromGsc } from "../src/lib/harvest-gsc";

function arg(name: string): string | null {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

/** 위치 인수(플래그가 아닌 첫 인수) = 애드센스 수익(USD). */
function positionalUsd(): number | null {
  const raw = process.argv.slice(2).find((a) => !a.startsWith("--"));
  if (raw === undefined) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`애드센스 수익이 숫자가 아닙니다: '${raw}' (예: 0.18)`);
  }
  return n;
}

function yesterdaySeoul(): string {
  const now = Date.now() - 24 * 60 * 60 * 1000;
  return new Date(now).toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });
}

function num(name: string): number | null {
  const raw = arg(name);
  if (raw === null) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} 이 0 이상의 숫자가 아닙니다: '${raw}'`);
  return n;
}

function won(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(2)}원`;
}

async function main() {
  const usd = positionalUsd() ?? num("usd");
  const affiliateKrw = num("affiliate");
  const note = arg("note");
  const date = arg("date") ?? yesterdaySeoul();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`--date 형식은 YYYY-MM-DD 입니다: '${date}'`);
  }

  // 클릭(분모)을 먼저 채운다 — 수익만 있고 클릭이 없으면 세션당 가치가 계산되지 않는다.
  const sync = await syncHarvestClicksFromGsc();
  if (sync.error) console.log(`⚠️ GSC 클릭 동기화 실패: ${sync.error}`);

  if (usd !== null || affiliateKrw !== null || note !== null) {
    upsertHarvestDay({
      date,
      ...(usd !== null ? { adsenseUsd: usd } : {}),
      ...(affiliateKrw !== null ? { affiliateKrw } : {}),
      ...(note !== null ? { note } : {}),
    });
    console.log(`기록: ${date} 애드센스 $${usd ?? "-"} / 제휴 ${affiliateKrw ?? 0}원${note ? ` / ${note}` : ""}`);
  } else {
    console.log("(기록 없음 — 현황만 출력합니다. 수익을 남기려면: npx tsx scripts/harvest-day.ts 0.18)");
  }

  const fx = getFx();
  const killMultiple = getKillMultiple();
  const baseline = getHarvestBaseline();
  const days = listHarvestDays(60);
  const verdict = harvestVerdict({ baseline, days, fx, killMultiple, today: todaySeoul() });
  const rolling = rollingSessionValueKrw(experimentDays(days, baseline), fx);

  console.log(`\n── 판정 [${verdict.status}] ──`);
  console.log(verdict.message);
  console.log(
    `현재 세션당 ${won(verdict.currentSessionValueKrw)} / baseline ${won(verdict.baselineSessionValueKrw)}` +
      ` / 합격선 ${won(verdict.targetSessionValueKrw)}` +
      (verdict.multipleOfBaseline !== null ? ` (×${verdict.multipleOfBaseline.toFixed(2)})` : "")
  );
  if (verdict.elapsedDays !== null) {
    console.log(
      `경과 ${verdict.elapsedDays}/${EXPERIMENT_WINDOW_DAYS}일 / 유효 데이터 ${verdict.dataDays}일` +
        ` / ${ROLLING_WINDOW_DAYS}일 이동창: 클릭 ${rolling.clicks}, 수익 ${Math.round(rolling.revenueKrw)}원`
    );
  }

  console.log(`\n── 최근 10일 (환율 ${fx}원/$) ──`);
  for (const d of days.slice(0, 10)) {
    const value = sessionValueKrw(d, fx);
    console.log(
      `${d.date}  $${d.adsenseUsd.toFixed(2).padStart(5)}  제휴 ${String(d.affiliateKrw).padStart(6)}원` +
        `  클릭 ${String(d.clicks ?? "—").padStart(4)}  세션당 ${won(value).padStart(8)}` +
        (d.note ? `  ${d.note}` : "")
    );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
