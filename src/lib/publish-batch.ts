import type Database from "better-sqlite3";
import { insertInArticleAds } from "./article-enhance";
import type { BodyImageSlot } from "./article-layout";
import {
  db,
  getAdsenseConfig,
  getDailyPublishCount,
  getPublishMode,
  getScheduleExcludeWeekends,
  type PublishMode,
} from "./db";
import { normalizeDraftStructure } from "./draft-structure";
import { enqueueJob, getJob, requestJobCancellation, type JobRecord } from "./jobs";
import { buildPublishHtml, publishHardBlocks, publishPlanChecks, publishPlanIssues, type PublishPlanCheck } from "./publish-plan";
import { computeSchedule, type ReadyItem } from "./publish-schedule";
import { collectBodyImages, ensureSelectedThumbnailValid } from "./thumbnail-cache";
import type { PublishResolutionOutcome } from "./publish-resolution";

export const PUBLISH_JOB_TYPE = "publish.run";
export const PUBLISH_HOME_TOPIC = "IT 인터넷";

// 티스토리 서버가 강제하는 계정별 하루 발행 한도. 예약글도 '등록일' 기준으로 카운트되며
// 초과 시 native alert로 발행이 거부된다(우리가 없앨 수 없는 플랫폼 정책). 배치가
// 오늘 등록할 글 수를 이 한도 - 오늘 이미 등록한 수 이하로 제한해 거부를 예방한다.
// 실측값은 50이나, 경계에서 막히지 않도록 살짝 보수적으로 둔다.
export const TISTORY_DAILY_PUBLISH_LIMIT = 50;

// 임시저장함 상한 — 에디터 임시저장 레이어의 안내 문구 실측("최대 100개의 글을
// 임시저장할 수 있습니다. 임시저장 글은 저장일로부터 90일간 보관됩니다.").
export const TISTORY_DRAFT_BOX_LIMIT = 100;

export type PublishItemStatus =
  | "pending"
  | "running"
  | "submitting"
  | "scheduled"
  | "failed"
  | "cancelled"
  | "uncertain";

// 임시저장 모드로 끝난 항목은 status='scheduled' + mode='draft' + handoff_at IS NULL 상태로
// 남는다 = "티스토리 임시저장함에 들어갔고, 사람이 발행하기를 기다림". 사람이 발행을 끝내고
// '발행 완료'를 누르면 handoff_at이 찍힌다. 실제 published 전환은 기존 RSS 검증이 처리한다.
export interface PublishHandoffItem {
  itemId: number;
  draftId: number;
  topicId: number;
  title: string;
  category: string;
  plannedAt: string; // 앱이 계획한 발행 시각(임시저장 payload에는 담기지 않아 사람이 직접 입력해야 함)
  draftSequence: number | null;
  savedAt: string | null;
  tags: string[];
}

interface ReadyRow {
  draft_id: number;
  topic_id: number;
  title: string;
  body_md: string | null;
  tags: string | null;
  meta_description: string | null;
  tistory_category: string | null;
  selected_thumbnail_key: string | null;
  keyword: string | null;
  category: string;
  difficulty: number;
  content_policy_version: string | null;
  evidence_bundle: string | null;
  collection_errors: string | null;
  quality_state: string | null;
}

export interface PublishUploadSnapshot {
  title: string;
  html: string;
  tags: string[];
  category: string | null;
  thumbnailPath: string;
  thumbnailHash: string;
  imageAlt: string;
  scheduledAt: string;
  homeTopic: string;
  // 본문 삽화 — 없을 수 있다(생성 실패·구형 초안). 대표 이미지만으로도 발행 가능.
  bodyImages?: { path: string; alt: string; hash: string; slot?: BodyImageSlot }[];
}

export interface PublishPlanItem {
  draftId: number;
  topicId: number;
  title: string;
  category: string;
  scheduledAt: string;
  dayOffset: number;
  slot: number;
  issues: string[];
  checks: PublishPlanCheck[];
  blockingIssues: number;
  // 발행을 물리적으로 막는 기계적 필수조건(대표 이미지·카테고리·script 태그) 개수.
  // 품질·편집 평가 block은 여기 포함되지 않으며 발행을 막지 않는다.
  hardBlockingIssues: number;
  warningIssues: number;
  upload: PublishUploadSnapshot;
}

export interface PublishPlanView {
  count: number;
  mode: PublishMode;
  excludeWeekends: boolean;
  readyCount: number;
  total: number;
  schedule: PublishPlanItem[];
  // 티스토리 하루 발행 한도로 이번 배치가 제한됐는지 여부와 남은 한도.
  // dailyLimitRemaining < readyCount 이면 일부만 발행되고 나머지는 다음날로 미뤄진다.
  dailyLimitRemaining: number;
  dailyLimitReached: boolean;
}

export interface PublishBatchItemView {
  id: number;
  position: number;
  draftId: number;
  topicId: number;
  title: string;
  category: string;
  scheduledAt: string;
  status: PublishItemStatus;
  step: string | null;
  progress: number;
  postId: number | null;
  url: string | null;
  diagnosticsDir: string | null;
  error: string | null;
  resolutionOutcome: PublishResolutionOutcome | null;
  resolutionNote: string | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
  mode: PublishMode;
  handoffAt: string | null;
}

export interface PublishBatchView {
  id: number;
  status: JobRecord["status"];
  cancelRequested: boolean;
  createdAt: string;
  updatedAt: string;
  error: string | null;
  total: number;
  completed: number;
  unresolved: number;
  resolvedScheduled: number;
  resolvedDraft: number;
  resolvedAbsent: number;
  // 임시저장까지 끝났고 사람이 발행하기를 기다리는 항목 수.
  awaitingHandoff: number;
  items: PublishBatchItemView[];
}

export async function buildPublishPlan(now = new Date(), conn: Database.Database = db()): Promise<PublishPlanView> {
  releaseOrphanedItems(conn);
  const rows = readyRows(conn);
  const count = getDailyPublishCount();
  const mode = getPublishMode();
  const excludeWeekends = getScheduleExcludeWeekends();
  const existingScheduled = occupiedSchedule(conn);
  const readyItems: ReadyItem[] = rows.map((row) => ({
    draftId: row.draft_id,
    topicId: row.topic_id,
    title: row.title,
    keyword: row.keyword,
    difficulty: row.difficulty,
    category: row.category,
  }));
  const allAssignments = computeSchedule(readyItems, count, existingScheduled, now, { excludeWeekends });
  // 티스토리 하루 발행 한도 사전 체크: 오늘 이미 등록한 활성 글 수를 빼고 남은 만큼만 이번
  // 배치에 넣는다(등록은 실행 시점=오늘 한 번에 일어나므로 예약 시각과 무관하게 오늘 카운트됨).
  // computeSchedule이 우선순위 순으로 정렬하므로 앞에서부터 잘라 상위 우선순위를 남긴다.
  // 임시저장 모드는 발행 한도 대신 임시저장함 상한(100개)에 걸린다.
  const dailyLimitRemaining =
    mode === "draft"
      ? Math.max(0, TISTORY_DRAFT_BOX_LIMIT - countAwaitingHandoff(conn))
      : Math.max(0, TISTORY_DAILY_PUBLISH_LIMIT - countPublishedToday(conn, now));
  const assignments = allAssignments.slice(0, dailyLimitRemaining);
  const dailyLimitReached = assignments.length < allAssignments.length;
  const byDraft = new Map(rows.map((row) => [row.draft_id, row]));
  const schedule = await Promise.all(assignments.map(async (assignment) => {
    const row = byDraft.get(assignment.draftId);
    if (!row) throw new Error(`publish draft ${assignment.draftId} disappeared`);
    const bodyMd = normalizeDraftStructure(row.body_md ?? "").bodyMd;
    const category = row.tistory_category ?? row.category ?? null;
    const input = {
      title: row.title,
      body_md: bodyMd,
      tags: row.tags,
      meta_description: row.meta_description,
      keyword: row.keyword,
      selected_thumbnail_key: row.selected_thumbnail_key,
      tistory_category: category,
      content_policy_version: row.content_policy_version,
      evidence_bundle: row.evidence_bundle,
      collection_errors: row.collection_errors,
      quality_state: row.quality_state,
    };
    const thumbnail = await ensureSelectedThumbnailValid(conn, row.draft_id, row.selected_thumbnail_key);
    const bodyImages = await collectBodyImages(conn, row.draft_id);
    const checkedInput = {
      ...input,
      thumbnail_validation: { ok: thumbnail.ok, error: thumbnail.error },
    };
    const checks = publishPlanChecks(checkedInput);
    return {
      draftId: assignment.draftId,
      topicId: assignment.topicId,
      title: assignment.title,
      category: assignment.category,
      scheduledAt: assignment.scheduledAt.toISOString(),
      dayOffset: assignment.dayOffset,
      slot: assignment.slot,
      issues: publishPlanIssues(checkedInput),
      checks,
      blockingIssues: checks.filter((check) => check.level === "block").length,
      hardBlockingIssues: publishHardBlocks(checks).length,
      warningIssues: checks.filter((check) => check.level === "warn").length,
      upload: {
        title: row.title,
        html: insertInArticleAds(buildPublishHtml(bodyMd, row.meta_description), getAdsenseConfig()),
        tags: (row.tags ?? "").split(",").map((tag) => tag.trim()).filter(Boolean),
        category,
        thumbnailPath: thumbnail.path ?? "",
        thumbnailHash: thumbnail.candidate?.contentHash ?? "",
        imageAlt: thumbnail.candidate?.altText ?? "",
        scheduledAt: assignment.scheduledAt.toISOString(),
        homeTopic: PUBLISH_HOME_TOPIC,
        bodyImages,
      },
    } satisfies PublishPlanItem;
  }));
  return {
    count,
    mode,
    excludeWeekends,
    readyCount: rows.length,
    total: schedule.length,
    schedule,
    dailyLimitRemaining,
    dailyLimitReached,
  };
}

// 오늘(로컬 날짜) 티스토리에 등록한 활성 글 수. 예약글도 등록일 기준으로 한도에 포함되므로
// created_at 로컬 날짜가 오늘인 취소되지 않은 post를 센다. 진행 중인 배치 항목도 곧 등록되므로
// 함께 센다(중복 방지 위해 post_id 없는 것만). 임시저장 모드 항목은 발행을 등록하지
// 않으므로(사람이 나중에 직접 발행) 이 한도에서 제외한다.
function countPublishedToday(conn: Database.Database, now: Date): number {
  const p = (n: number) => String(n).padStart(2, "0");
  const today = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
  const row = conn.prepare(
    `SELECT
       (SELECT COUNT(*) FROM posts
          WHERE cancelled_at IS NULL AND date(created_at, 'localtime') = ?) AS posts_today,
       (SELECT COUNT(*) FROM publish_job_items
          WHERE status IN ('pending', 'running', 'submitting') AND post_id IS NULL
            AND mode = 'publish') AS in_flight`
  ).get(today) as { posts_today: number; in_flight: number };
  return (row.posts_today ?? 0) + (row.in_flight ?? 0);
}

// 임시저장함에 이미 들어가 있고 아직 사람이 발행하지 않은 항목 수.
// 티스토리 임시저장함 상한(100개, 에디터 안내 문구 실측)에서 이만큼을 뺀 게 이번 배치 여유다.
function countAwaitingHandoff(conn: Database.Database): number {
  const row = conn.prepare(
    `SELECT COUNT(*) AS count FROM publish_job_items
     WHERE mode = 'draft'
       AND (
         status IN ('pending', 'running', 'submitting', 'uncertain')
         OR (status = 'scheduled' AND handoff_at IS NULL)
       )`
  ).get() as { count: number };
  return row.count ?? 0;
}

export async function enqueuePublishBatch(now = new Date()): Promise<{ batch: PublishBatchView; inserted: boolean }> {
  const conn = db();
  const active = activePublishJob(conn);
  if (active) return { batch: getPublishBatch(active.id, conn)!, inserted: false };
  const plan = await buildPublishPlan(now, conn);
  return conn.transaction(() => {
    const currentActive = activePublishJob(conn);
    if (currentActive) return { batch: getPublishBatch(currentActive.id, conn)!, inserted: false };
    const blocked = plan.schedule.filter((item) => item.hardBlockingIssues > 0);
    if (blocked.length > 0) {
      throw new Error(`발행 필수 항목 누락: ${blocked.map((item) => item.title).join(", ")}`);
    }
    // 임시저장 모드에서는 topic이 ready에 머무르므로(사람이 발행할 때까지) 화면의
    // '발행대기' 수가 남아 있어도 실제로 올릴 글은 없을 수 있다. 빈 배치를 만들지 않는다.
    if (plan.schedule.length === 0) {
      const awaiting = countAwaitingHandoff(conn);
      throw new Error(
        awaiting > 0
          ? `지금 올릴 글이 없습니다. 임시저장 ${awaiting}개가 사람의 발행을 기다리는 중입니다.`
          : "지금 올릴 글이 없습니다."
      );
    }
    const queued = enqueueJob(PUBLISH_JOB_TYPE, {
      count: plan.count,
      mode: plan.mode,
      excludeWeekends: plan.excludeWeekends,
      total: plan.total,
    }, {
      idempotencyKey: "publish:active",
      maxAttempts: 20,
      resourceKey: "tistory.write",
    });
    if (!queued.inserted) return { batch: getPublishBatch(queued.job.id, conn)!, inserted: false };
    // mode는 enqueue 시점에 고정한다. 배치 도중 설정이 바뀌어도 이미 큐에 들어간
    // 항목의 처리 방식이 달라지면 안 된다.
    const insert = conn.prepare(
      `INSERT INTO publish_job_items
         (job_id, position, draft_id, topic_id, title, category, scheduled_at, payload, mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    plan.schedule.forEach((item, position) => {
      insert.run(
        queued.job.id,
        position,
        item.draftId,
        item.topicId,
        item.title,
        item.category,
        item.scheduledAt,
        JSON.stringify(item.upload),
        plan.mode
      );
    });
    return { batch: getPublishBatch(queued.job.id, conn)!, inserted: true };
  }).immediate();
}

export function getActivePublishBatch(): PublishBatchView | null {
  const conn = db();
  releaseOrphanedItems(conn);
  const job = activePublishJob(conn);
  if (job) return getPublishBatch(job.id, conn);
  // 미해결 '확인 필요'가 남은 배치는 종료됐어도 화면에 계속 띄워 사람 판정을 받는다.
  // 단 '초기화'로 치운 항목(cleared_at)은 되살리지 않는다 — 그러지 않으면 나흘 지난
  // 배치가 취소 항목 수십 개를 끌고 화면에 영구히 붙어 있는다.
  const attention = conn.prepare(
    `SELECT j.id FROM jobs j
     WHERE j.queue_version = 1 AND j.type = ?
       AND EXISTS (
         SELECT 1 FROM publish_job_items pji
         WHERE pji.job_id = j.id AND pji.status = 'uncertain'
           AND pji.resolution_outcome IS NULL
           AND pji.cleared_at IS NULL
       )
     ORDER BY j.id DESC LIMIT 1`
  ).get(PUBLISH_JOB_TYPE) as { id: number } | undefined;
  return attention ? getPublishBatch(attention.id, conn) : null;
}

export function getPublishBatch(id: number, conn: Database.Database = db()): PublishBatchView | null {
  if (!Number.isInteger(id) || id <= 0) return null;
  releaseOrphanedItems(conn);
  const job = getJobFrom(conn, id);
  if (!job || job.type !== PUBLISH_JOB_TYPE || job.queue_version !== 1) return null;
  const rows = conn.prepare(
    `SELECT id, position, draft_id, topic_id, title, category, scheduled_at, status,
             step, progress, post_id, tistory_url, diagnostics_dir, error,
             resolution_outcome, resolution_note, resolved_at, resolved_by,
             mode, handoff_at
     FROM publish_job_items WHERE job_id = ? AND cleared_at IS NULL ORDER BY position`
  ).all(id) as Array<{
    id: number; position: number; draft_id: number; topic_id: number; title: string;
    category: string; scheduled_at: string; status: PublishItemStatus; step: string | null;
    progress: number; post_id: number | null; tistory_url: string | null;
    diagnostics_dir: string | null; error: string | null;
    resolution_outcome: "confirmed_scheduled" | "confirmed_absent" | null;
    resolution_note: string | null; resolved_at: string | null; resolved_by: string | null;
    mode: PublishMode; handoff_at: string | null;
  }>;
  const items = rows.map((row) => ({
    id: row.id,
    position: row.position,
    draftId: row.draft_id,
    topicId: row.topic_id,
    title: row.title,
    category: row.category,
    scheduledAt: row.scheduled_at,
    status: row.status,
    step: row.step,
    progress: row.progress,
    postId: row.post_id,
    url: row.tistory_url,
    diagnosticsDir: row.diagnostics_dir,
    error: row.error,
    resolutionOutcome: row.resolution_outcome === "confirmed_scheduled" && row.resolution_note?.startsWith("confirmed_draft: ")
      ? "confirmed_draft" as const : row.resolution_outcome,
    resolutionNote: row.resolution_note,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
    mode: row.mode,
    handoffAt: row.handoff_at,
  }));
  return {
    id: job.id,
    status: job.status,
    cancelRequested: job.cancel_requested_at_ms !== null,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
    error: job.error,
    total: items.length,
    completed: items.filter((item) => ["scheduled", "failed", "cancelled", "uncertain"].includes(item.status)).length,
    unresolved: items.filter((item) => item.status === "uncertain" && item.resolutionOutcome === null).length,
    resolvedScheduled: items.filter((item) => item.resolutionOutcome === "confirmed_scheduled").length,
    resolvedDraft: items.filter((item) => item.resolutionOutcome === "confirmed_draft").length,
    resolvedAbsent: items.filter((item) => item.resolutionOutcome === "confirmed_absent").length,
    awaitingHandoff: items.filter(
      (item) => item.mode === "draft" && item.status === "scheduled" && item.handoffAt === null
    ).length,
    items,
  };
}

/**
 * 임시저장까지 끝나고 사람의 발행을 기다리는 항목 목록 (오래된 계획 순).
 * 티스토리 관리자 임시저장함에서 직접 발행할 대기열이다.
 */
export function listPublishHandoffs(conn: Database.Database = db()): PublishHandoffItem[] {
  const rows = conn.prepare(
    `SELECT pji.id, pji.draft_id, pji.topic_id, pji.title, pji.category,
            pji.scheduled_at, pji.finished_at, pji.payload,
            d.tistory_draft_sequence
     FROM publish_job_items pji
     JOIN drafts d ON d.id = pji.draft_id
     WHERE pji.mode = 'draft' AND pji.status = 'scheduled' AND pji.handoff_at IS NULL
     ORDER BY pji.scheduled_at`
  ).all() as Array<{
    id: number; draft_id: number; topic_id: number; title: string; category: string;
    scheduled_at: string; finished_at: string | null; payload: string;
    tistory_draft_sequence: number | null;
  }>;
  return rows.map((row) => ({
    itemId: row.id,
    draftId: row.draft_id,
    topicId: row.topic_id,
    title: row.title,
    category: row.category,
    plannedAt: row.scheduled_at,
    draftSequence: row.tistory_draft_sequence,
    savedAt: row.finished_at,
    tags: safeTags(row.payload),
  }));
}

function safeTags(payload: string): string[] {
  try {
    const parsed = JSON.parse(payload) as { tags?: unknown };
    return Array.isArray(parsed.tags) ? parsed.tags.filter((tag): tag is string => typeof tag === "string") : [];
  } catch {
    return [];
  }
}

export function cancelPublishBatch(id: number): "cancelled" | "requested" | "terminal" | "not_found" {
  const job = getJob(id);
  if (!job || job.type !== PUBLISH_JOB_TYPE || job.queue_version !== 1) return "not_found";
  const result = requestJobCancellation(id, "사용자가 예약 발행을 취소했습니다.");
  if (result === "cancelled") {
    db().prepare(
      `UPDATE publish_job_items SET status = 'cancelled', step = '취소됨', progress = 100,
              finished_at = datetime('now'), updated_at = datetime('now')
       WHERE job_id = ? AND status = 'pending'`
    ).run(id);
  }
  return result;
}

/**
 * 종료된(succeeded/failed/cancelled) job에 남은 pending·running 항목을 정리한다.
 *
 * 배치가 세션 실패처럼 항목 루프에 들어가기도 전에 죽거나, 취소 요청이 job을 곧바로
 * 종료시키면 항목은 손대지 않은 채 pending으로 남는다. readyRows가 pending 항목이 있는
 * 초안을 제외하므로(중복 발행 방지) 이 잔여물은 해당 초안을 영구적으로 발행 대상에서
 * 빼버린다 — 화면의 '발행대기 N개'는 그대로인데 배치에는 아무것도 안 잡히는 원인.
 *
 * 이 항목들은 티스토리에 아무것도 보내지 않았으므로(fence=post_id 없음) 되돌릴 외부 효과가
 * 없다. cancelled로 닫아 초안을 다음 배치에 풀어준다. submitting 상태 또는 post_id가
 * 있는 항목은 uncertain으로 전환하여 원격 결과 확인 전까지 재시도를 막는다.
 */
export function releaseOrphanedItems(conn: Database.Database): number {
  return conn.transaction(() => {
    conn.prepare(`UPDATE publish_job_items SET cleared_at = NULL
      WHERE status = 'uncertain' AND resolution_outcome IS NULL AND cleared_at IS NOT NULL`).run();
    const fenced = conn.prepare(
      `UPDATE publish_job_items
          SET status = 'uncertain', step = '결과 확인 필요', progress = 100,
              error = COALESCE(error, '제출 중 배치가 종료되었습니다. 원격 결과를 직접 확인하세요.'),
              finished_at = datetime('now'), updated_at = datetime('now')
        WHERE (status = 'submitting' OR (status IN ('pending', 'running') AND post_id IS NOT NULL))
          AND EXISTS (SELECT 1 FROM jobs j WHERE j.id = publish_job_items.job_id
                      AND j.status IN ('succeeded', 'failed', 'cancelled'))`
    ).run().changes;
    conn.prepare(
      `UPDATE posts SET schedule_verification_detail = 'uncertain: batch ended during submission'
       WHERE cancelled_at IS NULL AND id IN (
         SELECT post_id FROM publish_job_items WHERE status = 'uncertain'
       ) AND schedule_verification_detail = 'publishing'`
    ).run();
    const released = conn.prepare(
      `UPDATE publish_job_items
          SET status = 'cancelled', step = '중단된 배치 정리', progress = 100,
              error = COALESCE(error, '이전 배치가 종료되어 발행되지 않았습니다.'),
              finished_at = datetime('now'), updated_at = datetime('now')
        WHERE status IN ('pending', 'running')
          AND post_id IS NULL
          AND EXISTS (
            SELECT 1 FROM jobs j
             WHERE j.id = publish_job_items.job_id
               AND j.status IN ('succeeded', 'failed', 'cancelled')
          )`
    ).run().changes;
    // A surviving remote sequence is evidence even if an old item ledger was
    // lost. Recreate only an uncertain local receipt, never a remote save.
    const missing = conn.prepare(`SELECT d.id, d.topic_id, d.title, d.tags,
        COALESCE(d.tistory_category, t.category) AS category, d.tistory_draft_sequence
      FROM drafts d JOIN topics t ON t.id = d.topic_id
      WHERE t.status = 'ready' AND d.tistory_draft_sequence IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM posts p WHERE p.draft_id = d.id AND p.cancelled_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM publish_job_items pji WHERE pji.draft_id = d.id AND (
          pji.status IN ('pending','running','submitting','uncertain') OR
          (pji.mode = 'draft' AND pji.status = 'scheduled' AND pji.handoff_at IS NULL)))`).all() as {
            id: number; topic_id: number; title: string | null; tags: string | null;
            category: string; tistory_draft_sequence: number;
          }[];
    if (missing.length) {
      const message = "원격 임시저장 번호는 남아 있지만 작업 이력이 없습니다. 임시저장함과 글 목록을 직접 확인하세요.";
      const recovered = conn.prepare(`INSERT INTO jobs
        (type, status, payload, error, queue_version, available_at_ms, attempts, max_attempts, finished_at_ms, resource_key)
        VALUES (?, 'failed', ?, ?, 1, ?, 1, 1, ?, 'tistory.write')`)
        .run(PUBLISH_JOB_TYPE, JSON.stringify({ recovery: "missing_draft_ledger" }), message, Date.now(), Date.now());
      for (const [position, draft] of missing.entries()) {
        conn.prepare(`INSERT INTO publish_job_items
          (job_id, position, draft_id, topic_id, title, category, scheduled_at, payload, status, mode, error, step, progress)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'uncertain', 'draft', ?, '임시저장 이력 확인 필요', 100)`)
          .run(recovered.lastInsertRowid, position, draft.id, draft.topic_id, draft.title ?? "", draft.category,
            new Date().toISOString(), JSON.stringify({ recoveredDraftSequence: draft.tistory_draft_sequence,
              tags: (draft.tags ?? "").split(",").map(tag => tag.trim()).filter(Boolean) }), message);
      }
    }
    return fenced + released + missing.length;
  })();
}

function readyRows(conn: Database.Database): ReadyRow[] {
  return conn.prepare(
    `SELECT d.id as draft_id, d.topic_id, d.title, d.body_md, d.tags, d.meta_description,
            d.tistory_category, d.selected_thumbnail_key, t.keyword, t.category, t.difficulty,
            a.policy_version as content_policy_version,
            a.evidence_bundle, a.collection_errors,
            COALESCE(d.quality_state, a.quality_state) as quality_state
     FROM topics t JOIN drafts d ON d.topic_id = t.id
     LEFT JOIN draft_content_audits a
       ON a.draft_id = d.id AND a.draft_revision = d.revision
      WHERE t.status = 'ready'
        AND d.tistory_draft_sequence IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM posts p
          WHERE p.draft_id = d.id AND p.scheduled_at IS NOT NULL AND p.cancelled_at IS NULL
       )
       AND NOT EXISTS (
         SELECT 1 FROM publish_job_items pji
          WHERE pji.draft_id = d.id
            AND (
              pji.status IN ('pending', 'running', 'submitting', 'uncertain')
              -- 임시저장까지 끝나고 사람의 발행을 기다리는 항목: topic은 아직 ready지만
              -- 티스토리 임시저장함에 이미 글이 있으므로 다시 올리면 중복이 된다.
              OR (pji.mode = 'draft' AND pji.status = 'scheduled' AND pji.handoff_at IS NULL)
            )
       )`
  ).all() as ReadyRow[];
}

function occupiedSchedule(conn: Database.Database): Date[] {
  const rows = conn.prepare(
    `SELECT scheduled_at FROM posts WHERE scheduled_at IS NOT NULL AND cancelled_at IS NULL
     UNION ALL
     SELECT scheduled_at FROM publish_job_items
       WHERE post_id IS NULL AND (
         status IN ('pending', 'running', 'submitting', 'uncertain')
         OR (mode = 'draft' AND status = 'scheduled' AND handoff_at IS NULL))`
  ).all() as { scheduled_at: string }[];
  return rows.map((row) => new Date(row.scheduled_at)).filter((date) => !Number.isNaN(date.getTime()));
}

function activePublishJob(conn: Database.Database): JobRecord | null {
  return (conn.prepare(
    `SELECT * FROM jobs WHERE queue_version = 1 AND type = ?
      AND status IN ('pending', 'running') ORDER BY id DESC LIMIT 1`
  ).get(PUBLISH_JOB_TYPE) as JobRecord | undefined) ?? null;
}

function getJobFrom(conn: Database.Database, id: number): JobRecord | null {
  return (conn.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as JobRecord | undefined) ?? null;
}
