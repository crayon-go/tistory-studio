import { NextResponse } from "next/server";
import { createDbBackup, deleteDbBackup, listDbBackups } from "@/lib/backups";
import { apiError, firstUnknownField, readJsonObject } from "@/lib/api-validation";

export async function GET() {
  return NextResponse.json({ backups: listDbBackups() });
}

export async function POST() {
  try {
    const backup = await createDbBackup();
    return NextResponse.json({ ok: true, backup, backups: listDbBackups() });
  } catch (error) {
    return apiError(500, "backup_failed", error instanceof Error ? error.message : String(error));
  }
}

export async function DELETE(req: Request) {
  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const unknown = firstUnknownField(parsed.value, ["name"]);
  if (unknown) return apiError(400, "unknown_field", `Unsupported field: ${unknown}.`, unknown);
  if (typeof parsed.value.name !== "string" || !parsed.value.name) {
    return apiError(400, "invalid_backup_name", "삭제할 백업 파일명이 필요합니다.", "name");
  }
  try {
    const deleted = deleteDbBackup(parsed.value.name);
    return NextResponse.json({ ok: true, deleted, backups: listDbBackups() });
  } catch (error) {
    return apiError(400, "delete_failed", error instanceof Error ? error.message : String(error));
  }
}
