import { NextResponse } from "next/server";
import { listPublishHandoffs, TISTORY_DRAFT_BOX_LIMIT } from "@/lib/publish-batch";
import { blogUrl } from "@/lib/blog-url";

// 임시저장까지 끝나고 사람의 발행을 기다리는 글 목록.
// 티스토리에는 임시저장 글로 바로 가는 딥링크가 없어서(에디터가 임시저장함 레이어에서만
// 불러온다) 에디터 주소만 함께 넘긴다. 사람은 에디터 → 임시저장함에서 글을 고른다.
export async function GET() {
  const items = listPublishHandoffs();
  return NextResponse.json({
    total: items.length,
    items,
    editorUrl: `${blogUrl()}/manage/newpost/`,
    draftBoxLimit: TISTORY_DRAFT_BOX_LIMIT,
  });
}
