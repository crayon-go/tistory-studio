import type { DraftJobView } from "./draft-jobs";
import type { JobsResponse } from "./ops-types";
import type { TopicSuggestJobView } from "./topic-suggest-jobs";

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

export async function fetchJson<T>(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<T> {
  const response = await fetch(input, init);
  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = text;
    }
  }
  if (!response.ok) {
    const message =
      body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error
        : body && typeof body === "object" && "message" in body && typeof body.message === "string"
          ? body.message
          : typeof body === "string" && body
            ? body
            : `HTTP ${response.status}`;
    throw new ApiError(response.status, message, body);
  }
  return body as T;
}

export async function poll<T>({
  request,
  onValue,
  shouldContinue,
  intervalMs,
  signal,
  onError,
}: {
  request: (signal: AbortSignal) => Promise<T>;
  onValue: (value: T) => void | Promise<void>;
  shouldContinue: (value: T) => boolean;
  intervalMs: number;
  signal: AbortSignal;
  onError?: (error: unknown) => void;
}): Promise<void> {
  while (!signal.aborted) {
    try {
      const value = await request(signal);
      if (signal.aborted) return;
      await onValue(value);
      if (!shouldContinue(value)) return;
    } catch (error) {
      if (signal.aborted || isAbortError(error)) return;
      if (!onError) throw error;
      onError(error);
    }
    await abortableDelay(intervalMs, signal);
  }
}

export function listDraftJobs(ids: number[] = [], signal?: AbortSignal) {
  const params = ids.length > 0 ? `?ids=${ids.join(",")}` : "";
  return fetchJson<{ jobs: DraftJobView[] }>(`/api/draft/jobs${params}`, { signal });
}

export function enqueueTopicSuggest(category: string | null) {
  return fetchJson<{ jobId: number; inserted: boolean }>("/api/topics/suggest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(category ? { category } : {}),
  });
}

export function listTopicSuggestJobs(ids: number[] = [], signal?: AbortSignal) {
  const params = ids.length > 0 ? `?ids=${ids.join(",")}` : "";
  return fetchJson<{ jobs: TopicSuggestJobView[] }>(`/api/topics/suggest${params}`, {
    signal,
    cache: "no-store",
  });
}

export function cancelTopicSuggestJob(id: number) {
  return fetchJson<{ job: TopicSuggestJobView; cancellation: "cancelled" | "requested" }>(
    `/api/topics/suggest/${id}`,
    { method: "DELETE" }
  );
}

export function retryTopicSuggestJob(id: number) {
  return fetchJson<{ jobId: number; retryOfId: number }>(`/api/topics/suggest/${id}`, {
    method: "POST",
  });
}

export function listOpsJobs({
  status = "",
  type = "",
  limit,
  signal,
}: {
  status?: string;
  type?: string;
  limit: number;
  signal?: AbortSignal;
}) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (status) params.set("status", status);
  if (type) params.set("type", type);
  return fetchJson<JobsResponse>(`/api/ops/jobs?${params.toString()}`, { signal });
}

export function retryOpsJob(id: number) {
  return fetchJson<{ jobId: number }>("/api/ops/jobs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, action: "retry" }),
  });
}

export function cancelOpsJob(id: number) {
  return fetchJson<{ cancellation: "cancelled" | "requested" }>("/api/ops/jobs", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, status: "cancelled", error: "수동 취소 처리" }),
  });
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
