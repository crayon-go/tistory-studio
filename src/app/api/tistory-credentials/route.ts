import { NextResponse } from "next/server";
import {
  getCredentialStatus,
  setCredentials,
  clearCredentials,
} from "@/lib/tistory-credentials";
import { clearLoginBackoff } from "@/lib/tistory-auto-login";
import { apiError, firstUnknownField, readJsonObject } from "@/lib/api-validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 저장 상태 조회 — 아이디만, 비밀번호는 절대 반환 안 함.
export function GET() {
  return NextResponse.json(getCredentialStatus());
}

// 자격증명 저장/갱신.
export async function PUT(req: Request) {
  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const unknown = firstUnknownField(body, ["id", "password"]);
  if (unknown) return apiError(400, "unknown_field", `Unsupported field: ${unknown}.`, unknown);
  if (typeof body.id !== "string" || body.id.trim() === "") {
    return apiError(400, "invalid_id", "아이디가 필요합니다.", "id");
  }
  if (typeof body.password !== "string" || body.password === "") {
    return apiError(400, "invalid_password", "비밀번호가 필요합니다.", "password");
  }
  setCredentials(body.id, body.password);
  // 자격증명이 바뀌었으니 이전 실패 백오프를 리셋.
  clearLoginBackoff();
  return NextResponse.json({ saved: true, id: body.id.trim() });
}

// 자격증명 삭제.
export function DELETE() {
  clearCredentials();
  clearLoginBackoff();
  return NextResponse.json({ saved: false, id: null });
}
