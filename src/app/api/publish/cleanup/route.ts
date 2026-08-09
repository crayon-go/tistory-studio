import { NextResponse } from "next/server";
import { clearPublishLeftovers } from "@/lib/publish-cleanup";
import { getActivePublishBatch } from "@/lib/publish-batch";

// 발행 바 화면 정리('초기화') — 끝난 배치가 남긴 취소·확인 필요 표시를 치운다.
// 항목을 삭제하지 않고 cleared_at만 찍으므로 이력은 DB에 남는다.
// 활성 발행 의도가 걸린 '확인 필요'는 사람 판정이 필요해 남겨두고 개수로 알려준다.
export async function POST() {
  const result = clearPublishLeftovers();
  return NextResponse.json({ ...result, batch: getActivePublishBatch() });
}
