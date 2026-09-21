import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { topicPriority, topicPriorityLabel } from "@/lib/content-analysis";

interface TopicCandidateRow {
  id: number;
  title: string;
  keyword: string | null;
  status: "queued" | "drafting" | "thumbnailing" | "review" | "ready" | "scheduled" | "published" | "archived";
  difficulty: number;
  opportunity_type: string | null;
  opportunity_score: number | null;
  opportunity_signals: string | null;
  competition_difficulty: string | null;
  expires_at: string | null;
}

export async function GET() {
  const conn = db();
  const topics = conn
    .prepare(
      `SELECT id, title, keyword, status, difficulty,
               opportunity_type, opportunity_score, opportunity_signals, competition_difficulty, expires_at
       FROM topics
       WHERE status IN ('queued','drafting','thumbnailing','review','ready')
       ORDER BY id DESC
       LIMIT 100`
    )
    .all() as TopicCandidateRow[];

  const today = topics
    .map((topic) => ({
      id: topic.id,
      title: topic.title,
      status: topic.status,
      score: topicPriority(topic),
      label: topicPriorityLabel(topicPriority(topic)),
      opportunityType: topic.opportunity_type,
      opportunityScore: topic.opportunity_score,
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);

  const upcoming = conn
    .prepare(
      `SELECT t.id as topicId, d.id as draftId, d.title, p.scheduled_at
       FROM posts p
       JOIN drafts d ON d.id = p.draft_id
       JOIN topics t ON t.id = d.topic_id
       WHERE t.status = 'scheduled' AND p.scheduled_at IS NOT NULL
         AND p.cancelled_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM publish_job_items pji WHERE pji.draft_id = d.id AND (
             pji.status IN ('pending', 'running', 'submitting', 'uncertain')
             OR (pji.mode = 'draft' AND pji.status = 'scheduled' AND pji.handoff_at IS NULL))
         )
       ORDER BY p.scheduled_at ASC
       LIMIT 5`
    )
    .all();

  const failures = conn
    .prepare(
      `SELECT pf.id, pf.failure_type, pf.error, pf.failed_at, d.title
       FROM publish_failures pf
       LEFT JOIN drafts d ON d.id = pf.draft_id
       ORDER BY pf.failed_at DESC
       LIMIT 3`
    )
    .all();
  const recentFailureCount = conn
    .prepare("SELECT COUNT(*) as count FROM publish_failures WHERE failed_at > datetime('now', '-24 hours')")
    .get() as { count: number };

  const jobs = conn
    .prepare("SELECT status, COUNT(*) as count FROM jobs GROUP BY status")
    .all();

  const experiments = conn
    .prepare(
      `SELECT opportunity_type, COUNT(*) as count,
              AVG(opportunity_score) as avgScore,
              AVG(body_len) as avgBodyLen,
              AVG(h2_count) as avgH2
       FROM content_experiments
       GROUP BY opportunity_type
       ORDER BY count DESC
       LIMIT 6`
    )
    .all();

  const refreshPlan = conn
    .prepare(
      `SELECT page, impressions, ctr, position, reasons, status
       FROM content_refresh_tasks
       WHERE status IN ('queued','in_progress')
       ORDER BY impressions DESC
       LIMIT 5`
    )
    .all();

  const counts = {
    queued: topics.filter((topic) => topic.status === "queued").length,
    review: topics.filter((topic) => topic.status === "review").length,
    ready: topics.filter((topic) => topic.status === "ready").length,
    scheduled: upcoming.length,
    recentFailures: recentFailureCount.count,
  };

  return NextResponse.json({
    generatedAt: new Date().toISOString(),
    headline: headline(counts),
    counts,
    today,
    upcoming,
    failures,
    jobs,
    experiments,
    refreshPlan: refreshPlan.map((row) => ({
      ...(row as Record<string, unknown>),
      reasons: parseReasons((row as { reasons?: string | null }).reasons ?? null),
    })),
  });
}

function headline(counts: { queued: number; review: number; ready: number; scheduled: number; recentFailures: number }): string {
  if (counts.recentFailures > 0) return `최근 실패 ${counts.recentFailures}건 확인 필요`;
  if (counts.ready > 0) return `발행대기 ${counts.ready}건 예약 실행 가능`;
  if (counts.review > 0) return `검수 대기 ${counts.review}건 먼저 처리`;
  if (counts.queued > 0) return `생성 가능한 후보 ${counts.queued}건`;
  return "운영 대기 상태입니다";
}

function parseReasons(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}
