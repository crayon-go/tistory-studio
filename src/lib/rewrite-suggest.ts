import { anthropic, completedModelText, DRAFT_MODEL_ID, DRAFT_OUTPUT_CONFIG } from "./anthropic";
import { runModelRequest } from "./model-request";
import { pickXmlTag } from "./llm-output";
import { CONTENT_POLICY } from "./content-policy";

// 저CTR 글의 제목·메타·도입부 개선안을 LLM으로 생성한다.
// 글 본문(현재 제목·도입부)과 GSC 실측 유입 검색어를 근거로,
// "검색 의도에 맞는 제목"을 만드는 것이 목표. 본문은 건드리지 않는다.

export interface RewriteQuery {
  query: string;
  impressions: number;
  clicks: number;
  position: number;
}

export interface RewriteSuggestInput {
  url: string;
  currentTitle: string;
  intro: string; // 현재 도입부 첫 문단
  facts: string; // 글에 실제 담긴 구체 정보(가격·수치 등) — 낚시 방지
  queries: RewriteQuery[]; // GSC 실측 유입 검색어 (노출 내림차순)
}

export interface RewriteSuggestion {
  diagnosis: string;
  title: string;
  meta: string;
  intro: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
  };
}

const SYSTEM_PROMPT = `당신은 한국어 블로그 SEO/카피라이팅 전문가입니다. 구글 검색결과 상위에 노출되는데도 클릭률(CTR)이 낮은 글의 "제목·메타 설명·도입부 첫 문단"만 다듬습니다. 본문 내용·이미지·사실은 절대 바꾸지 않습니다.

## 핵심 원칙
- 사람은 검색결과에서 자기가 입력한 검색어가 제목에 보일 때 클릭합니다. 따라서 **실측 유입 검색어 중 노출이 가장 높은 것의 핵심 단어를 제목 앞쪽**에 넣으세요.
- 제목은 30~40자. 대괄호·꺾쇠 같은 어수선한 기호는 피하세요.
- 글에 **실제로 있는 정보(구체 수치·가격 등)만** 약속하세요. 과장·낚시 금지.
- 메타 설명은 ${CONTENT_POLICY.meta.preferredMinChars}~${CONTENT_POLICY.meta.preferredMaxChars}자 권장, 최대 ${CONTENT_POLICY.meta.maxChars}자로 핵심 검색어와 글의 구체적 가치를 포함.
- 도입부는 기존 글의 화자·말투(존댓말, 1인칭, 이모지 등)를 유지하되, 핵심 키워드를 첫 문장에 배치(티스토리가 본문 앞부분을 검색 설명으로 자동 추출하므로).

## 출력 형식 (이 XML 태그만, 외부 텍스트 금지)
<diagnosis>CTR이 낮은 핵심 원인 2~3문장</diagnosis>
<title>개선된 제목 (30~40자)</title>
<meta>메타 설명 (${CONTENT_POLICY.meta.preferredMinChars}~${CONTENT_POLICY.meta.preferredMaxChars}자 권장)</meta>
<intro>도입부 첫 문단 개선안 (기존 톤 유지)</intro>`;

function buildUserPrompt(input: RewriteSuggestInput): string {
  const queryLines = input.queries
    .map(
      (q) =>
        `  - "${q.query}" | 노출 ${q.impressions}회 · 클릭 ${q.clicks} · 평균순위 ${q.position.toFixed(1)}`
    )
    .join("\n");
  return [
    `## 글 정보 (${input.url})`,
    `- 현재 제목: ${input.currentTitle}`,
    `- 도입부 첫 문단: ${input.intro}`,
    `- 글에 담긴 구체 정보(이 범위 안에서만 약속): ${input.facts}`,
    "",
    "## 실측 유입 검색어 (구글 서치콘솔) — 노출 내림차순",
    queryLines || "  (데이터 없음)",
    "",
    "위 검색어 의도에 맞춰 제목·메타·도입부 개선안을 출력 형식대로 작성하세요.",
  ].join("\n");
}

export async function generateRewriteSuggestion(
  input: RewriteSuggestInput,
  signal?: AbortSignal
): Promise<RewriteSuggestion> {
  const suggestion = await runModelRequest(async (requestSignal) => {
    const message = await anthropic().messages.create({
      model: DRAFT_MODEL_ID,
      max_tokens: 2000,
      output_config: DRAFT_OUTPUT_CONFIG,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: buildUserPrompt(input) }],
    }, { signal: requestSignal, maxRetries: 0 });
    requestSignal.throwIfAborted();
    const text = completedModelText(message);
    const title = pickXmlTag(text, "title");
    const diagnosis = pickXmlTag(text, "diagnosis");
    const meta = pickXmlTag(text, "meta");
    const intro = pickXmlTag(text, "intro");
    if (!title || !diagnosis || !meta || !intro) {
      throw new Error("Malformed rewrite response: required XML fields missing or empty");
    }
    return {
      diagnosis,
      title,
      meta,
      intro,
      usage: {
        inputTokens: message.usage.input_tokens,
        outputTokens: message.usage.output_tokens,
      },
    };
  }, { signal, timeoutMs: 120_000 });
  signal?.throwIfAborted();
  return suggestion;
}
