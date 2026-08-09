import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { daysAgo, isAuthorized, queryGsc } from "@/lib/gsc";
import {
  deriveStrategyPerformanceWeights,
  summarizeStrategyPerformance,
  type StrategyPostMeta,
} from "@/lib/strategy-performance";

export const maxDuration = 60;

export async function GET(req: Request) {
  if (!isAuthorized()) {
    return NextResponse.json({ error: "GSC OAuth 미연결" }, { status: 400 });
  }

  const url = new URL(req.url);
  const days = Math.min(Math.max(Number(url.searchParams.get("days") ?? 90), 7), 180);
  const startDate = daysAgo(days + 2);
  const endDate = daysAgo(2);

  const gscRows = await queryGsc({
    startDate,
    endDate,
    dimensions: ["page"],
    rowLimit: 1000,
  });

  const metas = db()
    .prepare(
      `SELECT p.tistory_url as url,
              d.title,
              t.opportunity_type as opportunityType,
              t.opportunity_score as opportunityScore,
              t.opportunity_signals as opportunitySignals,
              t.competition_difficulty as competitionDifficulty
       FROM posts p
       JOIN drafts d ON d.id = p.draft_id
       JOIN topics t ON t.id = d.topic_id
       WHERE p.tistory_url IS NOT NULL AND p.tistory_url != ''
         AND p.cancelled_at IS NULL`
    )
    .all() as StrategyPostMeta[];

  const summary = summarizeStrategyPerformance(
    metas,
    gscRows.map((row) => ({
      url: row.keys[0] ?? "",
      clicks: row.clicks,
      impressions: row.impressions,
      ctr: row.ctr,
      position: row.position,
    }))
  );
  const weights = deriveStrategyPerformanceWeights(summary);

  return NextResponse.json({
    range: { startDate, endDate, days },
    ...summary,
    feedback: {
      eligible: weights.eligible,
      suppressionReason: weights.suppressionReason,
      eligiblePosts: weights.eligiblePosts,
      eligibleImpressions: weights.eligibleImpressions,
      attributionCoverage: weights.attributionCoverage,
    },
  });
}
