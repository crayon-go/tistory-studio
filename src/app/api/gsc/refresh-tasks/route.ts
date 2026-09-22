import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { clampNumber } from "@/lib/utils";
import { hasUnresolvedRewriteForPost } from "@/lib/rewrite-jobs";
import { rewritePostIdFromUrl } from "@/lib/post-edit-rewrite";

interface RefreshTaskInput {
  page?: string;
  clicks?: number;
  impressions?: number;
  ctr?: number;
  position?: number;
  reasons?: string[];
}

const STATUSES = new Set(["queued", "in_progress", "done", "snoozed"]);

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const status = searchParams.get("status") ?? "";
  const limit = clampNumber(Number(searchParams.get("limit") ?? 50), 1, 200);
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (status && STATUSES.has(status)) {
    where.push("crt.status = ?");
    params.push(status);
  }

  const conn = db();
  const tasks = conn
    .prepare(
      `SELECT crt.id, crt.page, crt.clicks, crt.impressions, crt.ctr, crt.position,
              crt.reasons, crt.status, crt.created_at, crt.updated_at,
               crt.suggested_diagnosis, crt.suggested_title, crt.suggested_meta, crt.suggested_intro,
               crt.suggestion_revision, crt.suggest_job_id, crt.latest_apply_attempt_id,
               crt.applied_at, crt.apply_result,
               sj.status as suggest_job_status, sj.progress as suggest_job_progress,
               sj.error as suggest_job_error,
               raa.state as apply_state, raa.job_id as apply_job_id,
               aj.status as apply_job_status, aj.progress as apply_job_progress,
               aj.error as apply_job_error, raa.diagnostics_dir as apply_diagnostics_dir,
               raa.resolution_outcome as apply_resolution_outcome,
              d.id as draft_id, d.title as draft_title, t.id as topic_id
       FROM content_refresh_tasks crt
       LEFT JOIN posts p ON p.tistory_url = crt.page AND p.cancelled_at IS NULL
       LEFT JOIN drafts d ON d.id = p.draft_id
       LEFT JOIN topics t ON t.id = d.topic_id
       LEFT JOIN jobs sj ON sj.id = crt.suggest_job_id
       LEFT JOIN rewrite_apply_attempts raa ON raa.id = crt.latest_apply_attempt_id
       LEFT JOIN jobs aj ON aj.id = raa.job_id
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY crt.created_at ASC, crt.id ASC
       LIMIT ?`
    )
    .all(...params, limit) as {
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
    suggested_title: string | null;
    suggested_diagnosis: string | null;
    suggested_meta: string | null;
    suggested_intro: string | null;
    applied_at: string | null;
    apply_result: string | null;
    draft_id: number | null;
    draft_title: string | null;
    topic_id: number | null;
    suggestion_revision: number;
    suggest_job_id: number | null;
    latest_apply_attempt_id: number | null;
    suggest_job_status: string | null;
    suggest_job_progress: string | null;
    suggest_job_error: string | null;
    apply_state: string | null;
    apply_job_id: number | null;
    apply_job_status: string | null;
    apply_job_progress: string | null;
    apply_job_error: string | null;
    apply_diagnostics_dir: string | null;
    apply_resolution_outcome: string | null;
  }[];

  const counts = conn
    .prepare(
      `SELECT status, COUNT(*) as count
       FROM content_refresh_tasks
       GROUP BY status
       ORDER BY status`
    )
    .all() as { status: string; count: number }[];
  const measureJob = conn.prepare(
    `SELECT id, status, progress, error FROM jobs
     WHERE queue_version = 1 AND type = 'rewrite.measure' AND status IN ('pending','running')
     ORDER BY id DESC LIMIT 1`
  ).get() as { id: number; status: string; progress: string | null; error: string | null } | undefined;

  return NextResponse.json({
    tasks: tasks.map((task) => ({
      ...task,
      reasons: parseReasons(task.reasons),
      suggestJob: task.suggest_job_id ? {
        id: task.suggest_job_id,
        status: task.suggest_job_status,
        progress: parseJson(task.suggest_job_progress),
        error: task.suggest_job_error,
      } : null,
      applyOperation: task.latest_apply_attempt_id ? {
        attemptId: task.latest_apply_attempt_id,
        state: task.apply_state,
        jobId: task.apply_job_id,
        jobStatus: task.apply_job_status,
        progress: parseJson(task.apply_job_progress),
        error: task.apply_job_error,
        diagnosticsDir: task.apply_diagnostics_dir,
        resolutionOutcome: task.apply_resolution_outcome,
      } : null,
    })),
    counts,
    measureJob: measureJob ? { ...measureJob, progress: parseJson(measureJob.progress) } : null,
  });
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as RefreshTaskInput;
  const page = typeof body?.page === "string" ? body.page.trim() : "";
  if (rewritePostIdFromUrl(page) === null) {
    return NextResponse.json({ error: "Rewrite target must be an article on the configured TISTORY_BLOG_URL." }, { status: 400 });
  }

  const clicks = Math.max(0, Math.floor(Number(body.clicks ?? 0)));
  const impressions = Math.max(0, Math.floor(Number(body.impressions ?? 0)));
  const ctr = Number.isFinite(body.ctr) ? Number(body.ctr) : 0;
  const position = Number.isFinite(body.position) ? Number(body.position) : 0;

  const conn = db();
  const result = conn
    .prepare(
      `INSERT INTO content_refresh_tasks (
        page, clicks, impressions, ctr, position, reasons, status, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'queued', datetime('now'))
       ON CONFLICT(page) DO UPDATE SET
         clicks = excluded.clicks,
         impressions = excluded.impressions,
         ctr = excluded.ctr,
         position = excluded.position,
         reasons = excluded.reasons,
         status = 'queued',
         updated_at = datetime('now')`
    )
    .run(page, clicks, impressions, ctr, position, JSON.stringify(body.reasons ?? []));

  return NextResponse.json({ ok: true, id: result.lastInsertRowid, page });
}

export async function PATCH(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { id?: number; status?: string };
  const id = Number(body.id);
  const status = body.status ?? "";
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ error: "유효한 id가 필요합니다." }, { status: 400 });
  }
  if (!STATUSES.has(status)) {
    return NextResponse.json({ error: "유효한 status가 필요합니다." }, { status: 400 });
  }

  const result = db()
    .prepare(
      `UPDATE content_refresh_tasks
       SET status = ?, updated_at = datetime('now')
       WHERE id = ?`
    )
    .run(status, id);

  if (result.changes === 0) {
    return NextResponse.json({ error: "작업을 찾을 수 없습니다." }, { status: 404 });
  }

  return NextResponse.json({ ok: true, id, status });
}

export async function DELETE(req: Request) {
  const { searchParams } = new URL(req.url);
  const id = Number(searchParams.get("id"));
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ error: "유효한 id가 필요합니다." }, { status: 400 });
  }

  const conn = db();
  return conn.transaction(() => {
    const task = conn.prepare("SELECT page FROM content_refresh_tasks WHERE id = ?").get(id) as { page: string } | undefined;
    if (!task) return NextResponse.json({ error: "작업을 찾을 수 없습니다." }, { status: 404 });
    const blocked = conn.prepare(
      `SELECT 1 FROM content_refresh_tasks crt
       LEFT JOIN jobs sj ON sj.id = crt.suggest_job_id
       LEFT JOIN rewrite_apply_attempts raa ON raa.task_id = crt.id
       LEFT JOIN jobs aj ON aj.id = raa.job_id
       WHERE crt.id = ? AND (
         sj.status IN ('pending','running') OR aj.status IN ('pending','running') OR
         raa.state IN ('submitting', 'uncertain')
       ) LIMIT 1`
    ).get(id);
    if (blocked || hasUnresolvedRewriteForPost(conn, task.page)) {
      return NextResponse.json({ error: "진행 중이거나 결과 확인이 필요한 작업은 삭제할 수 없습니다." }, { status: 409 });
    }
    conn.prepare("DELETE FROM content_refresh_tasks WHERE id = ?").run(id);

    return NextResponse.json({ ok: true, id });
  }).immediate();
}

function parseJson(value: string | null): unknown {
  if (!value) return null;
  try { return JSON.parse(value) as unknown; } catch { return null; }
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
