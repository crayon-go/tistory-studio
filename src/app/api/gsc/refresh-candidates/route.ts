import { NextResponse } from "next/server";
import { daysAgo, isAuthorized, queryGsc } from "@/lib/gsc";
import { db } from "@/lib/db";
import { evaluateRewriteEffect } from "@/lib/rewrite-effect";

export const maxDuration = 60;

interface HistoryRow {
  page: string;
  baseline_ctr: number | null;
  baseline_impressions: number;
  completed_count: number;
  last_completed_at: string | null;
  measure_due_at: string | null;
  measured_at: string | null;
  measured_ctr: number | null;
  measured_impressions: number | null;
  measured_position: number | null;
}

// 후보 최대 개수. 프론트에서 15개씩 페이지네이션하므로 넉넉히 내려준다.
const MAX_CANDIDATES = 200;

export async function GET() {
  if (!isAuthorized()) {
    return NextResponse.json({ error: "GSC OAuth 미연결" }, { status: 400 });
  }

  const rows = await queryGsc({
    startDate: daysAgo(92),
    endDate: daysAgo(2),
    dimensions: ["page"],
    rowLimit: 1000,
  });

  // 완료 이력(baseline CTR·완료 횟수·측정 결과)을 한 번에 읽어 page→이력 맵 구성.
  const history = new Map<string, HistoryRow>();
  for (const h of db()
    .prepare(
      `SELECT page, baseline_ctr, baseline_impressions, completed_count, last_completed_at,
              measure_due_at, measured_at, measured_ctr, measured_impressions, measured_position
       FROM content_refresh_history`
    )
    .all() as HistoryRow[]) {
    history.set(h.page, h);
  }
  const nowIso = new Date().toISOString();

  // 노출이 이 값 이상인 글은 모두 리라이트 후보로 본다 (넓게).
  // 구체적 개선 사유가 있으면 그것을 우선 보여주고, 없으면 일반 사유를 붙인다.
  const MIN_IMPRESSIONS = 50;

  const candidates = rows
    .map((row) => {
      const page = row.keys[0] ?? "";
      const reasons: string[] = [];
      if (row.impressions >= 300 && row.ctr < 0.02) reasons.push("노출 대비 CTR 낮음");
      if (row.impressions >= 100 && row.position >= 8 && row.position <= 20) {
        reasons.push("검색 순위 보강권");
      }
      if (row.clicks >= 10 && row.position > 5) reasons.push("성과 있는 글의 순위 개선 여지");
      const h = history.get(page);
      // 리라이트 효과 판정 — 완료 이력이 있는 글만 의미 있음.
      const effect = h?.completed_count
        ? evaluateRewriteEffect(
            {
              baselineCtr: h.baseline_ctr,
              baselineImpressions: h.baseline_impressions ?? 0,
              measuredCtr: h.measured_ctr,
              measuredImpressions: h.measured_impressions ?? 0,
              measuredAt: h.measured_at,
              measureDueAt: h.measure_due_at,
            },
            nowIso
          )
        : null;
      return {
        page,
        clicks: row.clicks,
        impressions: row.impressions,
        ctr: row.ctr,
        position: row.position,
        reasons,
        // 완료 이력 — 큐에서 1회 완료 표시·CTR 상승/하락 비교에 사용.
        completedCount: h?.completed_count ?? 0,
        baselineCtr: h?.baseline_ctr ?? null,
        lastCompletedAt: h?.last_completed_at ?? null,
        // 리라이트 효과(+21일 측정) — verdict/label/deltaPoints
        effectVerdict: effect?.verdict ?? null,
        effectLabel: effect?.label ?? null,
      };
    })
    // 노출 MIN_IMPRESSIONS 이상인 글은 전부 후보. 이미 완료한 글은 노출이 낮아도
    // 재업데이트 판단(CTR 추이 확인)을 위해 계속 보여준다.
    .filter((item) => item.impressions >= MIN_IMPRESSIONS || item.completedCount > 0)
    // 구체적 사유가 없으면 일반 사유를 붙여 빈 칸을 막는다.
    .map((item) => ({
      ...item,
      reasons: item.reasons.length > 0 ? item.reasons : ["노출 있음 — 리라이트 검토"],
    }))
    .sort((a, b) => b.impressions - a.impressions || a.position - b.position)
    .slice(0, MAX_CANDIDATES);

  return NextResponse.json({ candidates });
}
