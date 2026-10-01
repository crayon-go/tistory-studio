import {
  claimJob,
  completeJob,
  failJob,
  heartbeatJob,
  updateJobProgress,
  type ClaimedJob,
  type JobProgress,
} from "./jobs";

export interface JobHandlerContext {
  job: ClaimedJob;
  payload: unknown;
  signal: AbortSignal;
  heartbeat: () => boolean;
  progress: (progress: JobProgress) => boolean;
}

export type JobHandler = (context: JobHandlerContext) => Promise<unknown>;
export type JobHandlerRegistry = Readonly<Record<string, JobHandler>>;

export interface WorkerOptions {
  owner: string;
  handlers: JobHandlerRegistry;
  types?: string[];
  excludeTypes?: string[];
  signal?: AbortSignal;
  pollMs?: number;
  leaseMs?: number;
  heartbeatMs?: number;
  onError?: (error: unknown, job: ClaimedJob) => void;
}

export class UnsupportedJobError extends Error {}

export class NonRetryableJobError extends Error {}

export async function runWorker(options: WorkerOptions): Promise<void> {
  const pollMs = options.pollMs ?? 1_000;
  while (!options.signal?.aborted) {
    const worked = await runWorkerOnce(options);
    if (!worked) await abortableDelay(pollMs, options.signal);
  }
}

export async function runWorkerOnce(options: WorkerOptions): Promise<boolean> {
  const leaseMs = options.leaseMs ?? 60_000;
  const heartbeatMs = options.heartbeatMs ?? Math.max(1_000, Math.floor(leaseMs / 4));
  const job = claimJob({
    owner: options.owner,
    leaseMs,
    types: options.types,
    excludeTypes: options.excludeTypes,
  });
  if (!job) return false;

  const controller = new AbortController();
  const abortFromParent = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", abortFromParent, { once: true });
  let leaseLost = false;
  const heartbeat = () => {
    const state = heartbeatJob(job.id, job.lease_token, { leaseMs });
    if (!state.ok) leaseLost = true;
    if (!state.ok || state.cancelRequested) controller.abort();
    return state.ok && !state.cancelRequested;
  };
  const timer = setInterval(heartbeat, heartbeatMs);
  timer.unref();

  try {
    const handler = options.handlers[job.type];
    if (!handler) throw new UnsupportedJobError(`No worker handler registered for ${job.type}`);
    const payload = parsePayload(job.payload);
    const result = await handler({
      job,
      payload,
      signal: controller.signal,
      heartbeat,
      progress(progress) {
        const state = updateJobProgress(job.id, job.lease_token, progress, { leaseMs });
        if (!state.ok) leaseLost = true;
        if (!state.ok || state.cancelRequested) controller.abort();
        return state.ok && !state.cancelRequested;
      },
    });
    const state = heartbeatJob(job.id, job.lease_token, { leaseMs });
    if (!state.ok) leaseLost = true;
    if (state.cancelRequested) {
      failJob(job.id, job.lease_token, "Job cancelled", { retryable: false });
    } else if (!leaseLost) {
      completeJob(job.id, job.lease_token, result);
    }
  } catch (error) {
    options.onError?.(error, job);
    if (!leaseLost) {
      const retryable = !(error instanceof UnsupportedJobError || error instanceof NonRetryableJobError);
      failJob(job.id, job.lease_token, errorMessage(error), { retryable });
    }
  } finally {
    clearInterval(timer);
    options.signal?.removeEventListener("abort", abortFromParent);
  }
  return true;
}

export function unsupportedHandler(type: string): JobHandler {
  return async () => {
    throw new UnsupportedJobError(`Worker handler for ${type} is not implemented`);
  };
}

function parsePayload(payload: string | null): unknown {
  if (payload === null) return null;
  try {
    return JSON.parse(payload) as unknown;
  } catch {
    throw new NonRetryableJobError("Job payload is not valid JSON");
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener("abort", done);
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}
