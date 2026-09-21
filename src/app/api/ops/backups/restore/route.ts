import { NextResponse } from "next/server";
import { BackupRestoreConflictError, listDbBackups, restoreDbBackup } from "@/lib/backups";
import { db } from "@/lib/db";
import { apiError, firstUnknownField, readJsonObject } from "@/lib/api-validation";
import { readWorkerRuntimeStatus } from "@/lib/runtime-status";

export async function POST(req: Request) {
  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const unknown = firstUnknownField(parsed.value, ["name"]);
  if (unknown) return apiError(400, "unknown_field", `Unsupported field: ${unknown}.`, unknown);
  if (typeof parsed.value.name !== "string" || !parsed.value.name) {
    return apiError(400, "invalid_backup_name", "복구할 백업 파일명이 필요합니다.", "name");
  }

  const worker = readWorkerRuntimeStatus();
  if (worker.status === "running") {
    return apiError(409, "worker_running", "실행 중인 worker를 중지한 뒤 DB를 복구하세요.");
  }
  const activeJobs = db().prepare(
    "SELECT COUNT(*) AS count FROM jobs WHERE queue_version = 1 AND status IN ('pending', 'running')"
  ).get() as { count: number };
  if (activeJobs.count > 0) {
    return apiError(409, "active_jobs", `대기 또는 실행 중인 durable job ${activeJobs.count}개를 정리한 뒤 복구하세요.`);
  }

  try {
    const result = await restoreDbBackup(parsed.value.name);
    return NextResponse.json({ ok: true, ...result, backups: listDbBackups() });
  } catch (error) {
    if (error instanceof BackupRestoreConflictError) {
      return apiError(409, "restore_effect_conflict", error.message);
    }
    return apiError(400, "restore_failed", error instanceof Error ? error.message : String(error));
  }
}
