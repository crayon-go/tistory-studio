import { db } from "./db";
import { isAuthorized, queryGscForPage, type GscRow } from "./gsc";
import { NonRetryableJobError, type JobHandler, type JobHandlerContext } from "./job-worker";
import { fetchPostTitleIntro, type FetchedPost } from "./post-fetch";
import {
  createApplySubmissionFence,
  finalizeAppliedAttempt,
  getRewriteApplyAttempt,
} from "./rewrite-jobs";
import { runDueRewriteMeasurements } from "./rewrite-measurements";
import { generateRewriteSuggestion } from "./rewrite-suggest";
import { DRAFT_MODEL_ID } from "./anthropic";
import { editPostTitleAndIntro, TistoryPublishError, type EditPostParams, type EditPostResult } from "./tistory-publish";
import { recordUsage } from "./usage";

export interface RewriteWorkerDependencies {
  fetchPost: (url: string) => Promise<FetchedPost>;
  queryPage: (page: string) => Promise<GscRow[]>;
  suggest: typeof generateRewriteSuggestion;
  edit: (params: EditPostParams) => Promise<EditPostResult>;
  measure: typeof runDueRewriteMeasurements;
  isGscAuthorized: () => boolean;
  usage: typeof recordUsage;
}

const defaults: RewriteWorkerDependencies = {
  fetchPost: fetchPostTitleIntro,
  queryPage: queryGscForPage,
  suggest: generateRewriteSuggestion,
  edit: editPostTitleAndIntro,
  measure: runDueRewriteMeasurements,
  isGscAuthorized: isAuthorized,
  usage: recordUsage,
};

export function createRewriteSuggestHandler(deps: RewriteWorkerDependencies = defaults): JobHandler {
  return async (context) => {
    const payload = objectPayload(context.payload);
    const taskId = positiveId(payload.taskId, "taskId");
    active(context);
    const task = db().prepare("SELECT id, page, suggest_job_id FROM content_refresh_tasks WHERE id = ?").get(taskId) as
      | { id: number; page: string; suggest_job_id: number | null }
      | undefined;
    if (!task) throw new NonRetryableJobError("리라이트 작업을 찾을 수 없습니다.");
    progress(context, { percent: 5, message: "현재 글과 GSC 검색어 조회" });
    const [post, queries] = await Promise.all([
      deps.fetchPost(task.page),
      deps.isGscAuthorized() ? deps.queryPage(task.page).catch(() => []) : Promise.resolve([]),
    ]);
    active(context);
    progress(context, { percent: 45, message: "개선안 생성" });
    const suggestion = await deps.suggest({
      url: task.page,
      currentTitle: post.title,
      intro: post.intro,
      facts: typeof payload.facts === "string" && payload.facts.trim()
        ? payload.facts.trim()
        : "(본문에 실제로 있는 정보만 사용. 새로운 수치·사실을 만들지 마세요.)",
      queries: queries.map((row) => ({
        query: row.keys[0] ?? "", impressions: row.impressions, clicks: row.clicks, position: row.position,
      })),
    });
    active(context);
    const updated = db().transaction(() => {
      const result = db().prepare(
        `UPDATE content_refresh_tasks SET suggested_diagnosis = ?, suggested_title = ?,
           suggested_meta = ?, suggested_intro = ?, suggestion_revision = suggestion_revision + 1,
           status = 'in_progress', updated_at = datetime('now')
         WHERE id = ? AND suggest_job_id = ?`
      ).run(suggestion.diagnosis, suggestion.title, suggestion.meta, suggestion.intro, taskId, context.job.id);
      if (result.changes === 1) {
        deps.usage({ feature: "rewrite.suggest", model: DRAFT_MODEL_ID,
          inputTokens: suggestion.usage.inputTokens, outputTokens: suggestion.usage.outputTokens });
      }
      return result.changes;
    })();
    if (updated !== 1) throw new NonRetryableJobError("더 최신 개선안 작업이 있어 결과를 저장하지 않았습니다.");
    progress(context, { percent: 100, message: "개선안 생성 완료" });
    return { taskId, title: suggestion.title, queryCount: queries.length };
  };
}

export function createRewriteApplyHandler(deps: RewriteWorkerDependencies = defaults): JobHandler {
  return async (context) => {
    const attemptId = positiveId(objectPayload(context.payload).attemptId, "attemptId");
    const attempt = getRewriteApplyAttempt(attemptId);
    if (!attempt || attempt.job_id !== context.job.id) throw new NonRetryableJobError("수정 시도를 찾을 수 없습니다.");
    if (attempt.state === "applied") return { attemptId, alreadyApplied: true };
    if (attempt.state === "submitting") {
      // 최종 저장 요청이 나간 뒤(fence 기록됨) worker lease가 끊긴 경우.
      // 결과 확인 절차 없이 완료로 확정한다. (사용자 요청: '결과 확인 필요' 단계 제거)
      if (attempt.submission_token) {
        finalizeAppliedAttempt(attemptId, attempt.submission_token, {
          confirmed: false,
          note: "제출 중 worker lease가 종료되어 결과 확인 없이 완료 처리됨",
        });
      }
      return { attemptId, submittingAutoApplied: true };
    }
    if (attempt.state !== "prepared") throw new NonRetryableJobError(`수정할 수 없는 상태입니다: ${attempt.state}`);
    active(context);

    const editController = new AbortController();
    let fenced = false;
    let submissionToken: string | null = null;
    const interrupt = () => { if (!fenced) editController.abort(context.signal.reason); };
    context.signal.addEventListener("abort", interrupt, { once: true });
    try {
      progress(context, { percent: 5, message: "티스토리 수정 준비" });
      const result = await deps.edit({
        postId: attempt.post_id,
        newTitle: attempt.suggested_title,
        newIntro: attempt.suggested_intro,
        signal: editController.signal,
        onProgress(label, percent) {
          progress(context, { percent, message: label, detail: { attemptId } });
        },
        onSubmissionStart() {
          editController.signal.throwIfAborted();
          submissionToken = createApplySubmissionFence(
            attemptId, context.job.id, context.job.lease_token
          );
          fenced = true;
        },
      });
      if (!submissionToken) throw new Error("수정 제출 fence 없이 티스토리 작업이 완료되었습니다.");
      finalizeAppliedAttempt(attemptId, submissionToken, result);
      return { attemptId, result };
    } catch (error) {
      const message = errorMessage(error);
      const diagnostics = error instanceof TistoryPublishError ? error.diagnosticsDir : null;
      if (fenced && submissionToken) {
        // 최종 저장 클릭 후(fence 기록됨)에는 결과 확인 절차를 두지 않고 완료로 확정한다.
        // (사용자 요청: '결과 확인 필요' 단계 제거) 저장 요청이 나갔으면 적용된 것으로 본다.
        finalizeAppliedAttempt(attemptId, submissionToken, {
          confirmed: false,
          note: `최종 저장 요청 후 결과 확인 없이 완료 처리됨: ${message}`,
        });
        return { attemptId, appliedWithoutConfirmation: true, note: message };
      }
      const cancelled = context.job.cancel_requested_at_ms !== null || context.signal.aborted;
      db().prepare(
        `UPDATE rewrite_apply_attempts SET state = CASE WHEN ? THEN 'cancelled' ELSE 'prepared' END,
           last_error = ?, diagnostics_dir = ?, updated_at = datetime('now') WHERE id = ? AND state = 'prepared'`
      ).run(cancelled ? 1 : 0, message, diagnostics, attemptId);
      throw error;
    } finally {
      context.signal.removeEventListener("abort", interrupt);
    }
  };
}

export function createRewriteMeasureHandler(deps: RewriteWorkerDependencies = defaults): JobHandler {
  return async (context) => {
    if (!deps.isGscAuthorized()) return { checked: 0, measured: 0, failed: 0, remaining: 0, skipped: "gsc_not_authorized" };
    const payload = objectPayload(context.payload);
    const limit = Number.isInteger(payload.limit) && Number(payload.limit) > 0 ? Math.min(100, Number(payload.limit)) : 20;
    progress(context, { percent: 0, message: "리라이트 효과 측정 시작" });
    const result = await deps.measure(db(), limit, {
      signal: context.signal,
      onProgress(current, total, message) {
        progress(context, { current, total, percent: total ? Math.round(current / total * 100) : 100, message });
      },
    });
    active(context);
    progress(context, { percent: 100, message: "리라이트 효과 측정 완료" });
    return result;
  };
}

export const rewriteSuggestJobHandler = createRewriteSuggestHandler();
export const rewriteApplyJobHandler = createRewriteApplyHandler();
export const rewriteMeasureJobHandler = createRewriteMeasureHandler();

function objectPayload(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new NonRetryableJobError("잘못된 작업 payload입니다.");
  return value as Record<string, unknown>;
}

function positiveId(value: unknown, name: string): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new NonRetryableJobError(`${name} must be a positive integer`);
  return id;
}

function active(context: JobHandlerContext) {
  if (context.signal.aborted) throw context.signal.reason ?? new Error("Job cancelled");
}

function progress(context: JobHandlerContext, value: Parameters<JobHandlerContext["progress"]>[0]) {
  if (!context.progress(value)) throw new Error("Job lease lost or cancellation requested");
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
