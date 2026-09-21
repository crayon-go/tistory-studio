import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requestJobCancellation, retryJob, supportsGenericJobControl } from "@/lib/jobs";
import { clampNumber } from "@/lib/utils";
import {
  apiError,
  firstUnknownField,
  isIntegerInRange,
  readJsonObject,
} from "@/lib/api-validation";

const STATUSES = new Set(["pending", "running", "succeeded", "failed", "cancelled"]);

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  for (const key of searchParams.keys()) {
    if (!["status", "type", "limit"].includes(key)) {
      return apiError(400, "unknown_query", `Unsupported query parameter: ${key}.`, key);
    }
  }
  const status = searchParams.get("status") ?? "";
  const type = searchParams.get("type") ?? "";
  const rawLimit = searchParams.get("limit");
  if (status && !STATUSES.has(status)) {
    return apiError(400, "invalid_status", "status must be a supported job status.", "status");
  }
  if (rawLimit !== null && !/^\d+$/.test(rawLimit)) {
    return apiError(400, "invalid_limit", "limit must be an integer between 1 and 200.", "limit");
  }
  const parsedLimit = rawLimit === null ? 100 : Number(rawLimit);
  if (!isIntegerInRange(parsedLimit, 1, 200)) {
    return apiError(400, "invalid_limit", "limit must be an integer between 1 and 200.", "limit");
  }
  const limit = clampNumber(parsedLimit, 1, 200);

  const where: string[] = [];
  const params: (string | number)[] = [Date.now()];
  if (status && STATUSES.has(status)) {
    where.push("status = ?");
    params.push(status);
  }
  if (type) {
    where.push("type = ?");
    params.push(type);
  }

  const conn = db();
  const jobs = conn
    .prepare(
      `SELECT id, type, status, payload, result, error, created_at, updated_at,
              queue_version, idempotency_key, available_at_ms, attempts, max_attempts,
              lease_owner, lease_expires_at_ms, heartbeat_at_ms, progress,
               cancel_requested_at_ms, started_at_ms, finished_at_ms, retry_of_id,
               resource_key,
              CASE
                 WHEN queue_version = 1 AND status = 'running'
                  AND lease_expires_at_ms IS NOT NULL AND lease_expires_at_ms <= ?
                 THEN 1
                 ELSE 0
              END as stale
       FROM jobs
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY id DESC
       LIMIT ?`
    )
    .all(...params, limit) as {
    id: number;
    type: string;
    status: string;
    payload: string | null;
    result: string | null;
    error: string | null;
    created_at: string;
    updated_at: string;
    stale: 0 | 1;
  }[];

  const types = conn
    .prepare("SELECT DISTINCT type FROM jobs ORDER BY type")
    .all() as { type: string }[];
  const statuses = conn
    .prepare("SELECT DISTINCT status FROM jobs ORDER BY status")
    .all() as { status: string }[];

  return NextResponse.json({
    jobs,
    types: types.map((row) => row.type),
    statuses: statuses.map((row) => row.status),
  });
}

export async function PATCH(req: Request) {
  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const unknown = firstUnknownField(body, ["id", "status", "error"]);
  if (unknown) return apiError(400, "unknown_field", `Unsupported field: ${unknown}.`, unknown);
  if (!isIntegerInRange(body.id, 1, Number.MAX_SAFE_INTEGER)) {
    return apiError(400, "invalid_job_id", "id must be a positive integer.", "id");
  }
  const id = body.id;
  const status = body.status;
  if (status !== "cancelled" && status !== "failed") {
    return NextResponse.json({ error: "cancelled 또는 failed 상태만 수동 지정할 수 있습니다." }, { status: 400 });
  }
  if (body.error !== undefined && typeof body.error !== "string") {
    return apiError(400, "invalid_field", "error must be a string.", "error");
  }

  const conn = db();
  const job = conn.prepare("SELECT queue_version, status, type FROM jobs WHERE id = ?").get(id) as
    | { queue_version: number; status: string; type: string }
    | undefined;
  if (!job) {
    return NextResponse.json({ error: "작업을 찾을 수 없습니다." }, { status: 404 });
  }
  if (job.queue_version !== 1) {
    return NextResponse.json({ error: "과거 작업 이력은 변경할 수 없습니다." }, { status: 409 });
  }
  if (!supportsGenericJobControl(job.type)) {
    return NextResponse.json({ error: "This job requires its feature-specific cancellation workflow." }, { status: 409 });
  }
  if (status !== "cancelled") {
    return NextResponse.json(
      { error: "durable 작업은 취소 요청만 수동 지정할 수 있습니다." },
      { status: 400 }
    );
  }
  const cancellation = requestJobCancellation(id, (body.error as string | undefined) ?? "수동 취소 요청");
  if (cancellation === "not_found") {
    return NextResponse.json({ error: "작업을 찾을 수 없습니다." }, { status: 404 });
  }
  if (cancellation === "terminal") {
    return NextResponse.json({ error: "이미 종료된 작업입니다." }, { status: 409 });
  }
  return NextResponse.json(
    { ok: true, id, status: cancellation === "cancelled" ? "cancelled" : "running", cancellation },
    { status: cancellation === "requested" ? 202 : 200 }
  );
}

export async function POST(req: Request) {
  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const unknown = firstUnknownField(body, ["id", "action"]);
  if (unknown) return apiError(400, "unknown_field", `Unsupported field: ${unknown}.`, unknown);
  if (!isIntegerInRange(body.id, 1, Number.MAX_SAFE_INTEGER)) {
    return apiError(400, "invalid_job_id", "id must be a positive integer.", "id");
  }
  if (body.action !== "retry") {
    return apiError(400, "invalid_job_action", "action must be retry.", "action");
  }
  const id = body.id;
  const source = db().prepare("SELECT queue_version, type FROM jobs WHERE id = ?").get(id) as
    | { queue_version: number; type: string }
    | undefined;
  if (!source) return NextResponse.json({ error: "작업을 찾을 수 없습니다." }, { status: 404 });
  if (source.queue_version !== 1) {
    return NextResponse.json({ error: "과거 작업 이력은 재시도할 수 없습니다." }, { status: 409 });
  }
  if (!supportsGenericJobControl(source.type)) {
    return NextResponse.json(
      { error: "This job requires its feature-specific recovery workflow." },
      { status: 409 }
    );
  }
  try {
    const retried = retryJob(id);
    return NextResponse.json({ ok: true, jobId: retried.id, status: retried.status, retryOfId: id }, { status: 202 });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 409 }
    );
  }
}
