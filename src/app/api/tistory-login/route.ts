import { NextResponse } from "next/server";
import { getCredentialStatus } from "@/lib/tistory-credentials";
import { runAutoLogin, autoLoginCooldownMs } from "@/lib/tistory-auto-login";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// 카카오 로그인은 리다이렉트가 여러 단계라 넉넉히.
export const maxDuration = 120;

// 두 로그인이 동시에 돌지 않도록 프로세스 내 단일 실행 가드.
let running = false;

// 버튼 활성/비활성 판단용 상태.
export function GET() {
  const status = getCredentialStatus();
  const cooldownMs = autoLoginCooldownMs(Date.now());
  return NextResponse.json({
    hasCredentials: status.saved,
    id: status.id,
    cooldownMs: cooldownMs === Infinity ? null : cooldownMs, // null = 잠금(수동 필요)
    locked: cooldownMs === Infinity,
    running,
  });
}

// 지금 재로그인.
export async function POST() {
  if (running) {
    return NextResponse.json(
      { ok: false, code: "running", message: "이미 로그인이 진행 중입니다." },
      { status: 409 }
    );
  }
  const status = getCredentialStatus();
  if (!status.saved) {
    return NextResponse.json(
      { ok: false, code: "no-credentials", message: "저장된 자격증명이 없습니다." },
      { status: 409 }
    );
  }
  running = true;
  try {
    const result = await runAutoLogin({ nowMs: Date.now() });
    const status = result.ok ? 200 : result.code === "error" ? 500 : 200;
    return NextResponse.json(result, { status });
  } finally {
    running = false;
  }
}
