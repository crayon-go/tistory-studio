import { verifyDbBackup } from "@/lib/backups";
import { apiError, firstUnknownField, readJsonObject } from "@/lib/api-validation";

export async function POST(req: Request) {
  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const unknown = firstUnknownField(parsed.value, ["name"]);
  if (unknown) return apiError(400, "unknown_field", `Unsupported field: ${unknown}.`, unknown);
  if (typeof parsed.value.name !== "string" || !parsed.value.name) {
    return apiError(400, "invalid_backup_name", "검증할 백업 파일명이 필요합니다.", "name");
  }
  try {
    const verification = await verifyDbBackup(parsed.value.name);
    return Response.json({ ok: true, verification });
  } catch (error) {
    return apiError(400, "verification_failed", error instanceof Error ? error.message : String(error));
  }
}
