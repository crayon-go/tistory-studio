import { NextResponse } from "next/server";
import { anthropic, DRAFT_MODEL_ID, DRAFT_OUTPUT_CONFIG } from "@/lib/anthropic";
import { pickXmlTag } from "@/lib/llm-output";

export const maxDuration = 120;

export async function POST(req: Request) {
  const { text, action } = (await req.json()) as { text?: string; action?: string };
  if (!text || text.trim().length < 20) {
    return NextResponse.json({ error: "수정할 문단을 20자 이상 선택해주세요." }, { status: 400 });
  }

  const prompt = [
    "선택한 블로그 문단을 이 블로그의 문체로 다듬어주세요.",
    "반드시 원래 의미는 유지하고, 결과 문단만 <result> 태그 안에 출력하세요.",
    action === "easy" ? "요청: 더 쉽게 풀어쓰기" : "",
    action === "example" ? "요청: 구체적인 예시를 보강하기" : "",
    action === "table" ? "요청: 가능하면 마크다운 표 중심으로 재구성하기" : "",
    action === "humanize" ? "요청: AI가 쓴 티 나는 표현을 줄이고 자연스럽게 고치기" : "",
    "",
    "<text>",
    text,
    "</text>",
  ]
    .filter(Boolean)
    .join("\n");

  try {
    const message = await anthropic().messages.create({
      model: DRAFT_MODEL_ID,
      max_tokens: 3000,
      output_config: DRAFT_OUTPUT_CONFIG,
      system: "당신은 한국어 테크 블로그 편집자입니다. 과장 없이 명료하고 친근한 '~합니다'체로 씁니다.",
      messages: [{ role: "user", content: prompt }],
    });
    const block = message.content.find((item) => item.type === "text");
    if (!block || block.type !== "text") throw new Error("응답 텍스트 없음");
    const result = pickXmlTag(block.text, "result") || block.text.trim();
    return NextResponse.json({ result });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
