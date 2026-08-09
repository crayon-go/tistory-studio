import { NextResponse } from "next/server";
import { buildPublishPlan } from "@/lib/publish-batch";

export async function GET() {
  const plan = await buildPublishPlan();
  return NextResponse.json({
    count: plan.count,
    mode: plan.mode,
    excludeWeekends: plan.excludeWeekends,
    readyCount: plan.readyCount,
    total: plan.total,
    dailyLimitRemaining: plan.dailyLimitRemaining,
    dailyLimitReached: plan.dailyLimitReached,
    schedule: plan.schedule.map((item) => ({
      draftId: item.draftId,
      topicId: item.topicId,
      title: item.title,
      category: item.category,
      scheduledAt: item.scheduledAt,
      dayOffset: item.dayOffset,
      slot: item.slot,
      issues: item.issues,
      checks: item.checks,
      blockingIssues: item.blockingIssues,
      warningIssues: item.warningIssues,
    })),
  });
}
