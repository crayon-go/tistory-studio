// 수확 실험의 GSC 연동 — 클릭(세션당 가치의 분모)을 자동으로 채운다.
//
// harvest.ts에서 분리한 이유: harvest.ts는 순수 계산·DB 계층이라 테스트가 googleapis를
// 끌어오지 않아야 한다. 그리고 이 동기화는 대시보드(/api/harvest)와 CLI(scripts/harvest-day.ts)
// 두 곳에서 쓰이므로, "확정 2일 지연" 같은 규칙이 두 벌로 갈라지면 안 된다.

import { db } from "./db";
import { daysAgo, getCached, isAuthorized, queryGsc, setCached } from "./gsc";
import { EXPERIMENT_WINDOW_DAYS, upsertHarvestDay } from "./harvest";

// 대시보드를 새로고침할 때마다 검색 콘솔 쿼터를 태우지 않기 위한 캐시.
const CLICKS_CACHE_HOURS = 6;

export async function syncHarvestClicksFromGsc(): Promise<{
  synced: number;
  error: string | null;
}> {
  if (!isAuthorized()) return { synced: 0, error: "GSC OAuth 미연결 — 클릭 자동 입력 불가" };
  // GSC는 최근 2~3일 데이터가 확정되지 않아 daysAgo(2)까지만 신뢰한다.
  const startDate = daysAgo(EXPERIMENT_WINDOW_DAYS + 14);
  const endDate = daysAgo(2);
  const cacheKey = `harvest_clicks_${startDate}_${endDate}`;
  let rows = getCached<{ date: string; clicks: number }[]>(cacheKey, CLICKS_CACHE_HOURS);
  if (!rows) {
    try {
      const raw = await queryGsc({ startDate, endDate, dimensions: ["date"], rowLimit: 100 });
      rows = raw.map((r) => ({ date: r.keys[0] ?? "", clicks: r.clicks }));
      setCached(cacheKey, rows);
    } catch (e) {
      return { synced: 0, error: e instanceof Error ? e.message : "GSC 조회 실패" };
    }
  }
  let synced = 0;
  db().transaction(() => {
    for (const row of rows ?? []) {
      if (!row.date) continue;
      upsertHarvestDay({ date: row.date, clicks: row.clicks });
      synced += 1;
    }
  })();
  return { synced, error: null };
}
