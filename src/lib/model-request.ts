import { setTimeout as sleep } from "node:timers/promises";

export interface ModelRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
}

export async function abortableModelSleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await sleep(ms, undefined, { signal });
  signal.throwIfAborted();
}

/**
 * Await the complete body/finalMessage inside request, passing its signal to the
 * transport with SDK maxRetries: 0. Keep persistence outside this callback:
 * a transport that ignores abort may finish after the caller has been rejected.
 * This per-call wrapper retries only errors with numeric status 429, never
 * ambiguous network/body failures. Durable queue retries are a separate policy
 * and may rerun a failed job. Retry-After/provider retry hints are ignored: use
 * configured exponential backoff (capped at 30 seconds) within the overall deadline.
 */
export async function runModelRequest<T>(
  request: (signal: AbortSignal) => PromiseLike<T>,
  { signal: parent, timeoutMs = 600_000, maxRetries = 2, retryDelayMs = 1_000 }: ModelRequestOptions = {}
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647 ||
      !Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10 ||
      !Number.isFinite(retryDelayMs) || retryDelayMs < 0 || retryDelayMs > 30_000) {
    throw new Error("Invalid model request deadline/retry options");
  }
  parent?.throwIfAborted();
  const controller = new AbortController();
  const signal = controller.signal;
  const deadline = performance.now() + timeoutMs;
  const expire = () => controller.abort(new DOMException("Model completion deadline exceeded", "TimeoutError"));
  const interrupt = () => controller.abort(parent?.reason);
  const check = () => {
    if (performance.now() >= deadline && !signal.aborted) expire();
    signal.throwIfAborted();
  };
  const timer = setTimeout(expire, timeoutMs);
  parent?.addEventListener("abort", interrupt, { once: true });
  let rejectAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(signal.reason);
    signal.addEventListener("abort", rejectAbort, { once: true });
  });
  try {
    const operation = async () => {
      for (let attempt = 0; ; attempt++) {
        check();
        try {
          const result = await request(signal);
          check();
          return result;
        } catch (error) {
          check();
          if (attempt >= maxRetries || !error || typeof error !== "object" ||
              !("status" in error) || error.status !== 429) throw error;
          await abortableModelSleep(Math.min(30_000, retryDelayMs * 2 ** attempt), signal);
        }
      }
    };
    return await Promise.race([operation(), aborted]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", interrupt);
    signal.removeEventListener("abort", rejectAbort);
    // Close response bodies/streams on all exits, including malformed output.
    controller.abort();
  }
}
