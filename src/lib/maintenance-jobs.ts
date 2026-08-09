import { db } from "./db";
import { isAuthorized } from "./gsc";
import { enqueueJob, type JobRecord } from "./jobs";
import type { JobHandler, JobHandlerContext } from "./job-worker";
import { markVerifiedPublished } from "./publish-verification";
import { runDueStrategyMeasurements } from "./strategy-measurements";
import { enqueueRewriteMeasurement } from "./rewrite-jobs";

export const PUBLISH_VERIFY_JOB_TYPE = "publish.verify";
export const STRATEGY_MEASURE_JOB_TYPE = "strategy.measure";
export const PUBLISH_VERIFY_INTERVAL_MS = 5 * 60 * 1000;
export const STRATEGY_MEASURE_INTERVAL_MS = 60 * 60 * 1000;
export const REWRITE_MEASURE_INTERVAL_MS = 60 * 60 * 1000;

export interface MaintenanceDependencies {
  verify: typeof markVerifiedPublished;
  measure: typeof runDueStrategyMeasurements;
  isGscAuthorized: typeof isAuthorized;
}

const defaultDependencies: MaintenanceDependencies = {
  verify: markVerifiedPublished,
  measure: runDueStrategyMeasurements,
  isGscAuthorized: isAuthorized,
};

export function enqueuePublishVerification(nowMs = Date.now()): { job: JobRecord; inserted: boolean } {
  return enqueueJob(PUBLISH_VERIFY_JOB_TYPE, { scheduledAt: new Date(nowMs).toISOString(), limit: 20 }, {
    idempotencyKey: PUBLISH_VERIFY_JOB_TYPE,
    maxAttempts: 3,
    availableAtMs: nowMs,
  });
}

export function enqueueStrategyMeasurement(nowMs = Date.now()): { job: JobRecord; inserted: boolean } {
  return enqueueJob(STRATEGY_MEASURE_JOB_TYPE, { scheduledAt: new Date(nowMs).toISOString(), limit: 20 }, {
    idempotencyKey: STRATEGY_MEASURE_JOB_TYPE,
    maxAttempts: 3,
    availableAtMs: nowMs,
  });
}

export function createPublishVerificationHandler(
  dependencies: MaintenanceDependencies = defaultDependencies
): JobHandler {
  return async (context) => {
    ensureActive(context);
    const limit = payloadLimit(context.payload);
    requireProgress(context, { current: 0, total: limit, percent: 0, message: "발행 확인 시작" });
    const result = await dependencies.verify(db(), limit, {
      signal: context.signal,
      onProgress(current, total, message) {
        if (!context.progress({ current, total, percent: percent(current, total), message })) {
          throw new Error("Job lease lost or cancellation requested");
        }
      },
    });
    ensureActive(context);
    requireProgress(context, { percent: 100, message: "발행 확인 완료" });
    return result;
  };
}

export function createStrategyMeasurementHandler(
  dependencies: MaintenanceDependencies = defaultDependencies
): JobHandler {
  return async (context) => {
    ensureActive(context);
    if (!dependencies.isGscAuthorized()) {
      requireProgress(context, { percent: 100, message: "GSC OAuth 미연결로 건너뜀" });
      return { checked: 0, measured: 0, remaining: 0, skipped: "gsc_not_authorized" };
    }
    const limit = payloadLimit(context.payload);
    requireProgress(context, { current: 0, total: limit, percent: 0, message: "전략 측정 시작" });
    const result = await dependencies.measure(db(), limit, {
      signal: context.signal,
      onProgress(current, total, message) {
        if (!context.progress({ current, total, percent: percent(current, total), message })) {
          throw new Error("Job lease lost or cancellation requested");
        }
      },
    });
    ensureActive(context);
    requireProgress(context, { percent: 100, message: "전략 측정 완료" });
    return result;
  };
}

export const publishVerificationJobHandler = createPublishVerificationHandler();
export const strategyMeasurementJobHandler = createStrategyMeasurementHandler();

export function startMaintenanceScheduler(
  signal: AbortSignal,
  options: {
    publishIntervalMs?: number;
    strategyIntervalMs?: number;
    rewriteIntervalMs?: number;
    onError?: (error: unknown) => void;
  } = {}
): () => void {
  const enqueueSafely = (enqueue: () => unknown) => {
    if (signal.aborted) return;
    try {
      enqueue();
    } catch (error) {
      options.onError?.(error);
    }
  };
  enqueueSafely(enqueuePublishVerification);
  enqueueSafely(enqueueStrategyMeasurement);
  enqueueSafely(enqueueRewriteMeasurement);

  const publishTimer = setInterval(
    () => enqueueSafely(enqueuePublishVerification),
    options.publishIntervalMs ?? PUBLISH_VERIFY_INTERVAL_MS
  );
  const strategyTimer = setInterval(
    () => enqueueSafely(enqueueStrategyMeasurement),
    options.strategyIntervalMs ?? STRATEGY_MEASURE_INTERVAL_MS
  );
  const rewriteTimer = setInterval(
    () => enqueueSafely(enqueueRewriteMeasurement),
    options.rewriteIntervalMs ?? REWRITE_MEASURE_INTERVAL_MS
  );
  publishTimer.unref();
  strategyTimer.unref();
  rewriteTimer.unref();
  const stop = () => {
    clearInterval(publishTimer);
    clearInterval(strategyTimer);
    clearInterval(rewriteTimer);
    signal.removeEventListener("abort", stop);
  };
  signal.addEventListener("abort", stop, { once: true });
  return stop;
}

function payloadLimit(payload: unknown): number {
  if (!payload || typeof payload !== "object" || !("limit" in payload)) return 20;
  const limit = Number((payload as { limit?: unknown }).limit);
  return Number.isInteger(limit) && limit > 0 && limit <= 100 ? limit : 20;
}

function percent(current: number, total: number): number {
  return total > 0 ? Math.round((current / total) * 100) : 100;
}

function ensureActive(context: JobHandlerContext) {
  if (context.signal.aborted) throw context.signal.reason ?? new Error("Job cancelled");
}

function requireProgress(context: JobHandlerContext, progress: Parameters<JobHandlerContext["progress"]>[0]) {
  if (!context.progress(progress)) throw new Error("Job lease lost or cancellation requested");
}
