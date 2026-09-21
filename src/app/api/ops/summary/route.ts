import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getBackupOperationsStatus, listDbBackups } from "@/lib/backups";
import { getStorageOperationsStatus } from "@/lib/filesystem-status";
import { readWorkerRuntimeStatus } from "@/lib/runtime-status";
import { checkWorkerFreshness } from "@/lib/worker-freshness";

export async function GET() {
  const conn = db();

  const usage = conn
    .prepare(
      `SELECT feature,
              COUNT(*) as calls,
              COALESCE(SUM(input_tokens), 0) as input_tokens,
              COALESCE(SUM(output_tokens), 0) as output_tokens,
              COALESCE(SUM(cache_read_tokens), 0) as cache_read_tokens,
              COALESCE(SUM(cache_create_tokens), 0) as cache_create_tokens
       FROM usage_events
       WHERE created_at > datetime('now', '-30 days')
       GROUP BY feature
       ORDER BY calls DESC, feature`
    )
    .all() as {
    feature: string;
    calls: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_create_tokens: number;
  }[];

  const usageByDay = conn
    .prepare(
      `SELECT date(created_at) as day,
              COUNT(*) as calls,
              COALESCE(SUM(input_tokens), 0) as input_tokens,
              COALESCE(SUM(output_tokens), 0) as output_tokens,
              COALESCE(SUM(cache_read_tokens), 0) as cache_read_tokens,
              COALESCE(SUM(cache_create_tokens), 0) as cache_create_tokens
       FROM usage_events
       WHERE created_at > datetime('now', '-14 days')
       GROUP BY date(created_at)
       ORDER BY day DESC`
    )
    .all() as {
    day: string;
    calls: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_create_tokens: number;
  }[];

  const usageByModel = conn
    .prepare(
      `SELECT COALESCE(model, 'unknown') as model,
              COUNT(*) as calls,
              COALESCE(SUM(input_tokens), 0) as input_tokens,
              COALESCE(SUM(output_tokens), 0) as output_tokens,
              COALESCE(SUM(cache_read_tokens), 0) as cache_read_tokens,
              COALESCE(SUM(cache_create_tokens), 0) as cache_create_tokens
       FROM usage_events
       WHERE created_at > datetime('now', '-30 days')
       GROUP BY COALESCE(model, 'unknown')
       ORDER BY calls DESC, model`
    )
    .all() as {
    model: string;
    calls: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_create_tokens: number;
  }[];

  const failures = conn
    .prepare(
      `SELECT pf.id, pf.draft_id, pf.topic_id, pf.scheduled_at,
              COALESCE(pf.failure_type, 'unknown') as failure_type,
              pf.diagnostics_dir, pf.error, pf.failed_at, d.title
       FROM publish_failures pf
       LEFT JOIN drafts d ON d.id = pf.draft_id
       ORDER BY pf.failed_at DESC
       LIMIT 5`
    )
    .all() as {
    id: number;
    draft_id: number;
    topic_id: number;
    scheduled_at: string | null;
    failure_type: string;
    diagnostics_dir: string | null;
    error: string;
    failed_at: string;
    title: string | null;
  }[];

  const jobs = conn
    .prepare(
      `SELECT status, COUNT(*) as count
       FROM jobs
       GROUP BY status
       ORDER BY status`
    )
    .all() as { status: string; count: number }[];

  const staleJobs = conn
    .prepare(
      `SELECT COUNT(*) as count
       FROM jobs
       WHERE queue_version = 1 AND status = 'running'
         AND lease_expires_at_ms IS NOT NULL AND lease_expires_at_ms <= ?`
    )
    .get(Date.now()) as { count: number };

  const recentJobs = conn
    .prepare(
      `SELECT id, type, status, payload, result, error, created_at, updated_at,
              queue_version, idempotency_key, available_at_ms, attempts, max_attempts,
              lease_owner, lease_expires_at_ms, heartbeat_at_ms, progress,
              cancel_requested_at_ms, started_at_ms, finished_at_ms, retry_of_id,
              CASE
                 WHEN queue_version = 1 AND status = 'running'
                  AND lease_expires_at_ms IS NOT NULL AND lease_expires_at_ms <= ?
                 THEN 1
                 ELSE 0
              END AS stale
       FROM jobs
       ORDER BY id DESC
       LIMIT 30`
    )
    .all(Date.now()) as {
    id: number;
    type: string;
    status: string;
    payload: string | null;
    result: string | null;
    error: string | null;
    created_at: string;
    updated_at: string;
  }[];

  const pendingPublishChecks = conn
    .prepare(
      `SELECT t.id as topic_id, d.id as draft_id, d.title, p.tistory_url, p.scheduled_at
       FROM topics t
       JOIN drafts d ON d.topic_id = t.id
       JOIN posts p ON p.draft_id = d.id
        WHERE t.status = 'scheduled'
          AND p.scheduled_at IS NOT NULL
          AND p.cancelled_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM publish_job_items pji
            WHERE pji.draft_id = d.id AND (
              pji.status IN ('pending', 'running', 'submitting', 'uncertain')
              OR (pji.mode = 'draft' AND pji.status = 'scheduled' AND pji.handoff_at IS NULL))
          )
          AND datetime(p.scheduled_at) <= datetime('now')
       ORDER BY p.scheduled_at ASC
       LIMIT 20`
    )
    .all() as {
    topic_id: number;
    draft_id: number;
    title: string | null;
    tistory_url: string | null;
    scheduled_at: string;
  }[];

  const upcomingScheduled = conn
    .prepare(
      `SELECT t.id as topic_id, d.id as draft_id, d.title, p.tistory_url, p.scheduled_at
       FROM topics t
       JOIN drafts d ON d.topic_id = t.id
       JOIN posts p ON p.draft_id = d.id
        WHERE t.status = 'scheduled'
          AND p.scheduled_at IS NOT NULL
          AND p.cancelled_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM publish_job_items pji
            WHERE pji.draft_id = d.id AND (
              pji.status IN ('pending', 'running', 'submitting', 'uncertain')
              OR (pji.mode = 'draft' AND pji.status = 'scheduled' AND pji.handoff_at IS NULL))
          )
          AND datetime(p.scheduled_at) > datetime('now')
       ORDER BY p.scheduled_at ASC
       LIMIT 20`
    )
    .all() as {
    topic_id: number;
    draft_id: number;
    title: string | null;
    tistory_url: string | null;
    scheduled_at: string;
    }[];

  const unresolvedPublishItems = conn
    .prepare(
      `SELECT pji.id, pji.job_id, pji.draft_id, pji.topic_id, pji.title,
              pji.scheduled_at, pji.error, pji.diagnostics_dir,
              p.tistory_url, p.schedule_verification_detail, j.status as job_status
       FROM publish_job_items pji
       JOIN jobs j ON j.id = pji.job_id
       LEFT JOIN posts p ON p.id = pji.post_id
       WHERE pji.status = 'uncertain' AND pji.resolution_outcome IS NULL
       ORDER BY pji.updated_at DESC
       LIMIT 50`
    )
    .all();

  const refreshTasks = conn
    .prepare(
      `SELECT crt.id, crt.page, crt.clicks, crt.impressions, crt.ctr, crt.position,
              crt.reasons, crt.status, crt.created_at, crt.updated_at,
              d.id as draft_id, d.title as draft_title, t.id as topic_id
       FROM content_refresh_tasks crt
       LEFT JOIN posts p ON p.tistory_url = crt.page AND p.cancelled_at IS NULL
       LEFT JOIN drafts d ON d.id = p.draft_id
       LEFT JOIN topics t ON t.id = d.topic_id
       ORDER BY CASE crt.status WHEN 'queued' THEN 1 WHEN 'in_progress' THEN 2 WHEN 'done' THEN 3 ELSE 4 END,
                crt.updated_at DESC
       LIMIT 20`
    )
    .all() as {
    id: number;
    page: string;
    clicks: number;
    impressions: number;
    ctr: number;
    position: number;
    reasons: string | null;
    status: string;
    created_at: string;
    updated_at: string;
    draft_id: number | null;
    draft_title: string | null;
    topic_id: number | null;
  }[];

  return NextResponse.json({
    fetchedAt: new Date().toISOString(),
    usage,
    usageByDay,
    usageByModel,
    failures,
    jobs,
    staleJobs: staleJobs.count,
    recentJobs,
    unresolvedPublishItems,
    backups: listDbBackups(5),
    operations: {
      worker: readWorkerRuntimeStatus(),
      workerFreshness: checkWorkerFreshness(),
      backup: getBackupOperationsStatus(),
      storage: getStorageOperationsStatus(),
    },
    pendingPublishChecks,
    upcomingScheduled,
    refreshTasks: refreshTasks.map((task) => ({
      ...task,
      reasons: parseReasons(task.reasons),
    })),
  });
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
