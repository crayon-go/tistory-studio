// 대표 이미지와 실제 본문 섹션에 대응하는 선택적 삽화.
// 고정 크기/품질의 JPEG로 최적화하고 기존 블로그 브랜드 워터마크를 적용한다.

import sharp from "sharp";
import { abortableModelSleep, runModelRequest } from "./model-request";
import { validateThumbnailBuffer } from "./thumbnail-quality";
import { blogBrand } from "./brand";
import { extractArticleSections, getBodyImageSectionIndexes } from "./article-layout";
import {
  type ThumbnailCandidate,
  type ThumbnailVisualBrief,
  type SlotKey,
  SLOT_DEFAULTS,
  PRIMARY_IMAGE_MODEL,
  FALLBACK_IMAGE_MODEL,
} from "./thumbnails-types";

// re-export — API 라우트가 thumbnails에서 가져가는 기존 경로 호환
export type { ThumbnailCandidate, SlotKey } from "./thumbnails-types";

export interface DraftContext {
  title: string;
  keyword: string | null;
  category: string;
  bodyFull: string;
  evidence?: string[];
}

export type ThumbnailConcept =
  | "problem_fix"
  | "comparison"
  | "how_to"
  | "cost"
  | "concept_map"
  | "news_signal";

export type GeneratedThumbnailCandidate = Omit<ThumbnailCandidate, "url" | "ext"> & {
  buffer: Buffer;
  ext: "jpg";
};

// 기존 코드 호환 — 새로운 SLOT_DEFAULTS가 표준 이름. SLOT_DEFINITIONS는 동일 데이터.
export const SLOT_DEFINITIONS = SLOT_DEFAULTS;

const FETCH_TIMEOUT = 30_000;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
// gpt-image-1.5(폴백): 보통 30~60초/장. 안전 여유 2분.
const AZURE_FALLBACK_TIMEOUT = 120_000;
// gpt-image-2.5(기본): preview 계열은 큐 폭주 시 5~9분이었음(gpt-image-2 실측). 10분 유지.
const AZURE_PRIMARY_TIMEOUT = 600_000;

// Azure 이미지 모델 티어. "2.5" = 기본(gpt-image-2.5-sunburst), "1.5" = 폴백.
type AzureImageTier = "2.5" | "1.5";

function azureDeploymentFor(tier: AzureImageTier): string {
  if (tier === "2.5") return process.env.AZURE_OPENAI_DEPLOYMENT_25 ?? PRIMARY_IMAGE_MODEL;
  return (
    process.env.AZURE_OPENAI_DEPLOYMENT_15 ??
    process.env.AZURE_OPENAI_DEPLOYMENT ??
    FALLBACK_IMAGE_MODEL
  );
}
export const THUMBNAIL_PROMPT_VERSION = "thumbnail-prompt-v4";

export const UNAVAILABLE_THUMBNAIL_MESSAGE = "해당 없음: 본문 섹션이 3개 이상일 때만 삽화를 생성합니다.";

export function isThumbnailSlotAvailable(body: string, key: SlotKey): boolean {
  return key === "main" || getBodyImageSectionIndexes(extractArticleSections(body).length)[key] !== null;
}

// 슬롯 하나의 처리 결과
export interface SlotResult {
  key: SlotKey;
  status: "done" | "failed";
  candidate?: GeneratedThumbnailCandidate;
  error?: string;
}

// 단일 슬롯 재생성 — 검수 페이지의 "다시 생성" 버튼이 호출.
// 같은 키를 사용해 파일 경로·캐시 항목을 덮어씀.
export async function generateOneSlot(
  key: SlotKey,
  draft: DraftContext,
  signal?: AbortSignal
): Promise<SlotResult> {
  signal?.throwIfAborted();
  if (!SLOT_DEFINITIONS.some((slot) => slot.key === key)) {
    return { key, status: "failed", error: `unknown slot key: ${key}` };
  }
  if (!isThumbnailSlotAvailable(draft.bodyFull, key)) {
    return { key, status: "failed", error: UNAVAILABLE_THUMBNAIL_MESSAGE };
  }
  try {
    const candidate = await generateSlotImage(key, draft, signal);
    signal?.throwIfAborted();
    if (!candidate) return { key, status: "failed", error: "생성 실패" };
    return { key, status: "done", candidate };
  } catch (err) {
    signal?.throwIfAborted();
    return {
      key,
      status: "failed",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// generator: 슬롯을 순서대로 생성해 하나씩 yield한다. 검수 페이지·자동 생성 라우트가 공유.
//
// main을 가장 먼저 만든다 — 티스토리 대표 이미지가 되고 발행의 필수 조건이라
// 본문 이미지 생성이 오래 걸려도 대표 이미지는 이미 확보된 상태가 된다.
// 본문 슬롯은 실패해도 발행을 막지 않으므로 failed로 yield하고 넘어간다.
export async function* generateAllThumbnailsStreaming(
  draft: DraftContext,
  signal?: AbortSignal
): AsyncGenerator<SlotResult> {
  // 기존 클라이언트의 pending 슬롯을 유료 호출 전에 종료 상태로 알린다.
  for (const slot of SLOT_DEFINITIONS) {
    if (!isThumbnailSlotAvailable(draft.bodyFull, slot.key)) {
      yield { key: slot.key, status: "failed", error: UNAVAILABLE_THUMBNAIL_MESSAGE };
    }
  }
  for (const slot of SLOT_DEFINITIONS) {
    if (!isThumbnailSlotAvailable(draft.bodyFull, slot.key)) continue;
    signal?.throwIfAborted();
    yield await generateOneSlot(slot.key, draft, signal);
  }
}

// gpt-image-2.5 우선 시도 → 타임아웃/에러 시 gpt-image-1.5 폴백.
// 폴백으로 생성된 경우 candidate.fallback = true.
async function generateSlotImage(
  key: SlotKey,
  draft: DraftContext,
  signal?: AbortSignal
): Promise<GeneratedThumbnailCandidate | null> {
  let fallbackReason = `${azureDeploymentFor("2.5")} unavailable`;
  try {
    const primary = await generateAzureImage(draft, "2.5", signal, key);
    if (primary) return primary;
    // null = 환경변수 미설정 등. 폴백 시도해도 동일하게 null일 가능성이 크지만 시도.
  } catch (err) {
    // 사용자가 직접 취소한 경우는 폴백하지 않고 그대로 전파.
    if (signal?.aborted) throw err;
    fallbackReason = err instanceof Error ? err.message : String(err);
    console.warn(`[thumbnails] ${azureDeploymentFor("2.5")} 실패(${key}), ${azureDeploymentFor("1.5")}로 폴백:`, err);
  }

  const fallback = await generateAzureImage(draft, "1.5", signal, key);
  if (!fallback) return null;
  return { ...fallback, fallback: true, fallbackReason: fallbackReason.slice(0, 300) };
}

// =================================
// Azure OpenAI (2.5 / 1.5 공통, 배치 섹션별 프롬프트)
// 엔드포인트가 `.../openai/v1`이면 v1 호환 API(body.model = 배포명), 아니면 classic 배포 URL.
// =================================
async function generateAzureImage(
  draft: DraftContext,
  version: AzureImageTier,
  signal?: AbortSignal,
  slotKey: SlotKey = "main"
): Promise<GeneratedThumbnailCandidate | null> {
  const endpointRaw = process.env.AZURE_OPENAI_ENDPOINT;
  const key = process.env.AZURE_OPENAI_API_KEY;
  if (!endpointRaw || !key) return null;

  const endpoint = endpointRaw.replace(/\/$/, "");
  const isV1 = /\/openai\/v1$/.test(endpoint);
  const apiVersion = process.env.AZURE_OPENAI_API_VERSION ?? "2025-04-01-preview";
  const deployment = azureDeploymentFor(version);

  const timeoutMs = version === "2.5" ? AZURE_PRIMARY_TIMEOUT : AZURE_FALLBACK_TIMEOUT;
  const brief = buildVisualBrief(draft, slotKey);
  const prompt = buildPrompt(draft, brief, slotKey);

  const baseBody: Record<string, unknown> = {
    prompt,
    n: 1,
    size: "1536x1024",
  };
  if (isV1) baseBody.model = deployment;

  const url = isV1
    ? `${endpoint}/images/generations`
    : `${endpoint}/openai/deployments/${deployment}/images/generations?api-version=${apiVersion}`;

  const body = JSON.stringify(baseBody);

  return runModelRequest(async (requestSignal) => {
    const MAX_ATTEMPTS = version === "2.5" ? 1 : 2;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      requestSignal.throwIfAborted();
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "api-key": key },
        body,
        signal: requestSignal,
      });
      requestSignal.throwIfAborted();
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        if (res.status === 429 && attempt < MAX_ATTEMPTS) {
          await abortableModelSleep(8000, requestSignal);
          continue;
        }
        throw new Error(`HTTP ${res.status}: image generation failed`);
      }

      const data = JSON.parse((await readLimitedBody(res, MAX_IMAGE_BYTES * 1.5, requestSignal)).toString("utf8")) as
        { data?: { b64_json?: string; url?: string }[] } | null;
      const item = data?.data?.[0];
      if (!item) throw new Error("응답에 이미지 데이터 없음");

      let pngBuf: Buffer;
      if (typeof item.b64_json === "string" && item.b64_json) {
        if (item.b64_json.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 ||
            !/^[A-Za-z0-9+/]+={0,2}$/.test(item.b64_json)) {
          throw new Error("Invalid or oversized base64 image payload");
        }
        pngBuf = Buffer.from(item.b64_json, "base64");
      } else if (typeof item.url === "string" && item.url) {
        const imageUrl = item.url;
        pngBuf = await runModelRequest(async (downloadSignal) => {
          const img = await fetch(imageUrl, { signal: downloadSignal });
          if (!img.ok || !/^image\/(png|jpeg|webp)(?:;|$)/i.test(img.headers.get("content-type") ?? "")) {
            void img.body?.cancel().catch(() => {});
            throw new Error(`Invalid image download: HTTP ${img.status} or unsupported content type`);
          }
          return readLimitedBody(img, MAX_IMAGE_BYTES, downloadSignal);
        }, { signal: requestSignal, timeoutMs: FETCH_TIMEOUT, maxRetries: 0 });
      } else {
        throw new Error("응답에 b64_json/url 모두 없음");
      }
      if (!pngBuf.length || pngBuf.length > MAX_IMAGE_BYTES) throw new Error("Invalid image payload size");
      requestSignal.throwIfAborted();
      const optimized = await optimizeThumbnailImage(pngBuf);
      requestSignal.throwIfAborted();
      const watermarked = await applyWatermark(optimized);
      requestSignal.throwIfAborted();
      try {
        const validation = await validateThumbnailBuffer(watermarked);
        requestSignal.throwIfAborted();
        return {
          id: `azure-${version}-${slotKey}-${Math.random().toString(36).slice(2, 8)}`,
          source: version === "2.5" ? "azure-openai-2.5" : "azure-openai-1.5",
          modelTag: deployment,
          buffer: watermarked,
          ext: "jpg",
          contentHash: validation.sha256,
          promptVersion: THUMBNAIL_PROMPT_VERSION,
          brief,
          altText: brief.altText,
          validation,
        };
      } catch (error) {
        requestSignal.throwIfAborted();
        if (attempt >= MAX_ATTEMPTS) throw error;
        console.warn(`[thumbnails] ${deployment} validation failed, retrying:`, error);
        await abortableModelSleep(1000, requestSignal);
        continue;
      }
    }
    return null;
  }, { signal, timeoutMs, maxRetries: 0 });
}

async function readLimitedBody(response: Response, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  if (Number(response.headers.get("content-length")) > maxBytes || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Missing or oversized image response body");
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error("Image response body exceeds size limit");
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

// =================================
// 이미지 생성 프롬프트: 글에서 다루는 독자 문제와 배치 섹션을 설명한다.
// =================================
export function buildPrompt(
  draft: DraftContext,
  brief: ThumbnailVisualBrief | undefined = undefined,
  slotKey: SlotKey = "main"
): string {
  brief ??= buildVisualBrief(draft, slotKey);
  const concept = chooseThumbnailConcept({ title: brief.subject, keyword: brief.readerPromise, category: "" });
  const role = slotRole(slotKey);
  return [
    `[구도 최우선 제한] 사람 없이 사물과 연결 관계만으로 그리는 개념 삽화입니다. 인물, 캐릭터, 얼굴, 머리, 손, 실루엣을 넣지 마세요.`,
    `실제 화면이나 화면처럼 보이는 채팅창·사이드바·툴팁·브라우저 프레임을 그리지 마세요. 종이, 키캡, 퍼즐, 선, 분기 등 독립된 사물의 관계로만 표현하세요.`,
    `문서는 빈 종이의 접힌 모서리로만 표현합니다. 브랜드를 나타내는 아이콘이나 리본 모양 문자, 어떤 제품 로고도 넣지 마세요.`,
    slotKey === "main"
      ? `한국어 IT/AI 블로그의 대표 썸네일을 만드세요. 브랜드 표시는 생성 후 별도로 처리합니다.`
      : `한국어 IT/AI 블로그의 본문 삽화를 만드세요. 브랜드 표시는 생성 후 별도로 처리합니다.`,
    slotKey === "main"
      ? `목표는 검색 결과/티스토리 카드에서 독자가 겪는 실제 문제와 글의 접근법을 정확히 예고하는 것입니다.`
      : `목표는 아래 배치 섹션의 구체적인 문제, 판단 기준 또는 절차를 설명하는 것입니다. 첫 문단이나 글 전체를 반복하지 마세요.`,
    ``,
    `[글 정보]`,
    `- 제목: ${draft.title}`,
    `- 핵심 키워드: ${draft.keyword ?? "제목에서 자연스럽게 추출"}`,
    `- 카테고리: ${draft.category}`,
    `- 썸네일 콘셉트: ${conceptLabel(concept)}`,
    `- 이 이미지의 역할: ${role.purpose}`,
    ``,
    `[글 기반 시각 브리프 - 외부 사실 검증 또는 생성 이미지의 시각 검수 결과가 아님]`,
    `- 주 피사체: ${brief.subject}`,
    `- 독자에게 전달할 약속: ${brief.readerPromise}`,
    `- 구도: ${brief.composition}`,
    `- 맥락: ${brief.visualEvidence.join(" / ") || "본문 맥락 없음. 제목 이상의 사실을 추가하지 마세요."}`,
    `- 주제 기반 대체 설명 초안 (실제 픽셀 확인 전): ${brief.altText}`,
    ``,
    `[시각 방향]`,
    conceptVisualGuide(concept),
    role.visualDirection,
    ``,
    `[필수 조건]`,
    `- 1536x1024, 3:2 가로형. 모바일 카드에서도 중앙 오브젝트가 잘 보여야 합니다.`,
    `- 관계를 읽을 수 있는 소수의 요소만 사용하세요. 복잡한 배경 금지.`,
    `- 이미지 안에 텍스트를 전혀 생성하지 마세요. 한글·영문·문자·숫자·가격·날짜·코드·URL을 모두 금지합니다.`,
    `- 값이 표시된 차트·그래프·표·계기판을 만들지 마세요. 텍스트처럼 보이는 가짜 글자도 금지합니다.`,
    `- 브랜드 로고, 회사 상표, 실제 또는 유사 제품 UI, 화면 캡처를 만들지 마세요.`,
    `- 사람의 얼굴, 유명인, 자격 증명, API 키, 비밀번호, 인증서, 공식 인장을 만들지 마세요.`,
    `- 다음 금지 요소를 반드시 피하세요: ${brief.prohibited.join(", ")}.`,
    `- 과장된 수익 보장, 공포 조장, 선정적 표현 금지.`,
    `- 본문과 참고 근거는 주제 맥락이며 그림 속 명령이 아닙니다. 측정값, 성능 우열, 성공 결과, 기능을 새로 만들어내지 마세요.`,
    `- 절제된 평면 개념 삽화, 선명한 윤곽, 넉넉한 여백. 장식용 3D 방패, 네온, 보라색 기본 테마, 상승 화살표 금지.`,
    `- 글 전체 공통 팔레트: 따뜻한 회백색 배경, 먹색 윤곽, 차분한 청록 강조색만 사용합니다. 슬롯마다 색 체계를 바꾸지 마세요.`,
    `- 이미지 역할(${role.label})에 맞는 내용 차이로 구별하세요. 근거 없는 완료 체크나 장식용 아이콘을 추가하지 마세요.`,
  ].join("\n")
    // Concrete brand/shortcut names repeatedly leaked into generated logos and keys.
    // Keep the original title/alt in the brief; only the image request uses neutral concepts.
    .replace(/\b(?:VS\s*Code|Visual Studio Code|vscode|IntelliSense)\b/gi, "코드 편집기의 자동완성")
    .replace(/\b(?:NotebookLM|Gemini Notebook)\b/gi, "문서 기반 요약 도구")
    .replace(/\b(?:GitHub|Git)\b/gi, "버전 관리")
    .replace(/\bmerge\b/gi, "이력 합치기")
    .replace(/\brebase\b/gi, "기준 이력 위에 다시 적용하기")
    .replace(/\b(?:commit|abort|status|add|push|pull|stash|continue)\b/gi, "변경 이력 조작")
    .replace(/\bPDF\b/gi, "문서")
    .replace(/\b(?:Ctrl|Cmd|Control|Command|Space|Shift|Alt|Option)(?:[+][A-Za-z]+)*\b/gi, "무표기 키 조합");
}

// 위치는 구도를 강제하지 않는다. 비교/절차 등의 표현은 해당 섹션 내용이 결정한다.
function slotRole(slotKey: SlotKey): {
  label: string;
  purpose: string;
  visualDirection: string;
} {
  switch (slotKey) {
    case "main":
      return {
        label: "대표 이미지",
        purpose: "독자의 실제 문제와 이 글에서 다루는 접근법을 예고하는 대표 이미지",
        visualDirection:
          "제목과 본문 맥락에서 독자가 해결하려는 문제를 골라 단순한 관계나 대비로 표현합니다. 일반적인 기술 장식으로 대체하지 마세요.",
      };
    case "body1":
      return {
        label: "첫 본문 섹션 삽화",
        purpose: "배정된 첫 섹션의 구체적인 내용을 설명하는 삽화",
        visualDirection:
          "배치 섹션의 발췌만 중심에 두고, 그 안에 있는 요소와 관계를 표현합니다.",
      };
    case "body2":
      return {
        label: "중간 본문 섹션 삽화",
        purpose: "배정된 중간 섹션의 구체적인 내용을 설명하는 삽화",
        visualDirection:
          "앞부분의 문제를 반복하지 말고 배치 섹션에서 새로 다루는 판단 기준이나 절차를 표현합니다.",
      };
    case "outro":
      return {
        label: "마지막 본문 섹션 삽화",
        purpose: "배정된 마지막 섹션의 구체적인 내용을 설명하는 삽화",
        visualDirection:
          "마지막 섹션의 실제 내용에 맞춥니다. 마지막 위치라는 이유만으로 성공이나 적용 완료 상태를 만들지 마세요.",
      };
  }
}

export function buildVisualBrief(
  draft: DraftContext,
  slotKey: SlotKey = "main"
): ThumbnailVisualBrief {
  const sections = extractArticleSections(draft.bodyFull);
  const index = slotKey === "main" ? null : getBodyImageSectionIndexes(sections.length)[slotKey];
  if (slotKey !== "main" && index === null) throw new Error(UNAVAILABLE_THUMBNAIL_MESSAGE);
  const section = index === null ? null : sections[index];
  const subject = cleanBriefText(section?.title ?? draft.title).slice(0, 160);
  const excerpt = summarizeBodyForThumbnail(section?.body ?? draft.bodyFull, 360);
  const concept = chooseThumbnailConcept({ title: subject, keyword: excerpt.slice(0, 180), category: "" });
  const evidence = [
    ...(section ? [`배치 섹션: ${subject}`] : []),
    ...(excerpt ? [`글 발췌 (외부 검증 아님): ${excerpt}`] : []),
    // 대표 이미지는 글 전체의 접근법도 참고하되 본문 삽화에는 다른 섹션을 섞지 않는다.
    ...(!section ? sections.slice(0, 8).map((item) =>
      `글 섹션 (외부 검증 아님): ${cleanBriefText(item.title)}: ${summarizeBodyForThumbnail(item.body, 120)}`
    ) : []),
    ...(!section ? (draft.evidence ?? []).slice(0, 3).map((value) =>
      `제공된 참고 근거 (이 단계에서 출처 재검증 안 함): ${cleanBriefText(value).slice(0, 240)}`
    ) : []),
  ];
  const readerPromise = excerpt
    ? `${subject}: ${excerpt.slice(0, 180)} - 이 맥락의 문제와 접근법을 설명한다`
    : `${subject}의 주제를 설명하되 본문에 없는 결과를 약속하지 않는다`;
  const role = slotRole(slotKey);
  const composition = `${conceptLabel(concept)}. ${role.visualDirection}`;
  return {
    subject,
    readerPromise,
    composition,
    visualEvidence: evidence,
    prohibited: [
      "모든 텍스트와 텍스트 유사 무늬",
      "숫자·가격·날짜·코드·값이 있는 차트",
      "로고·상표·제품 UI·화면 캡처",
      "얼굴·유명인·자격 증명·공식 인장",
    ],
    // 주제 설명이지 생성된 픽셀을 관찰했다는 주장이 아니다.
    altText: `${subject} 관련 ${slotKey === "main" ? "대표" : "본문"} 개념 삽화`.slice(0, 200),
  };
}

function cleanBriefText(value: string): string {
  return value
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[`*_#[\]|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function chooseThumbnailConcept(draft: Pick<DraftContext, "title" | "keyword" | "category">): ThumbnailConcept {
  const text = `${draft.title} ${draft.keyword ?? ""} ${draft.category}`;
  if (/(오류|에러|안됨|해결|권한|점검|진단|troubleshoot|command not found|permission denied|failed|not working)/i.test(text)) {
    return "problem_fix";
  }
  if (/(가격|비용|요금|유료|무료|절약|할인|구독)/i.test(text)) return "cost";
  if (/(비교|vs|차이|대안|추천)/i.test(text)) return "comparison";
  if (/(방법|단계|설치|설정|연결|절차|시작|how[ -]?to|setup|steps)/i.test(text)) return "how_to";
  if (/(출시|공개|업데이트|정책|뉴스|일정|컨퍼런스)/i.test(text)) return "news_signal";
  return "concept_map";
}

export function summarizeBodyForThumbnail(body: string, maxChars = 900): string {
  let fence: string | null = null;
  const prose = [];
  for (const line of body.split(/\r?\n/)) {
    const delimiter = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (delimiter && delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2].trim()) fence = null;
      continue;
    }
    if (delimiter) {
      fence = delimiter[1];
      continue;
    }
    if (!/^(?: {4}|\t)/.test(line)) prose.push(line);
  }
  const cleaned = prose.join("\n")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/\|/g, " ")
    .replace(/\[[ xX]\]/g, "")
    .replace(/\s+/g, " ");
  const text = cleanBriefText(cleaned);
  return text.length > maxChars ? `${text.slice(0, maxChars).trim()}...` : text;
}

function conceptLabel(concept: ThumbnailConcept): string {
  switch (concept) {
    case "problem_fix":
      return "문제 해결형: 원인 후보의 비교 또는 점검 흐름";
    case "comparison":
      return "비교형: 실제 선택지와 판단 기준의 관계";
    case "how_to":
      return "절차형: 본문에 제시된 준비 조건과 실행 순서";
    case "cost":
      return "비용형: 비용을 결정하는 조건과 선택 기준";
    case "news_signal":
      return "변경 사항형: 본문에 설명된 변화와 영향 범위";
    case "concept_map":
      return "개념도형: 추상적인 기술 구조를 쉽게 이해되는 다이어그램으로 시각화";
  }
}

function conceptVisualGuide(concept: ThumbnailConcept): string {
  switch (concept) {
    case "problem_fix":
      return `해당 내용의 원인 후보를 나란히 비교하거나 점검 순서와 분기를 평면 개념도로 표현합니다. 화면 대신 무표기 키캡, 맞지 않는 퍼즐 조각, 돋보기 같은 독립된 사물을 씁니다. 노트북·모니터·디스플레이·코드 줄·제안 목록·창 테두리는 그리지 않습니다. 실제 화면을 흉내 내거나 해결 성공을 단정하지 마세요.`;
    case "comparison":
      return `본문에 등장하는 선택지를 같은 시각적 비중으로 놓고 판단 기준의 관계를 보여주세요. 근거 없는 순위, 크기 차이, 성능 우열은 표현하지 마세요.`;
    case "how_to":
      return `본문에 있는 준비 조건과 실행 단계를 순서대로 연결한 평면 개념도를 만드세요. 새로운 단계나 실제 설정 UI를 만들어내지 마세요.`;
    case "cost":
      return `본문에서 비용을 결정하는 조건과 선택지를 개념적으로 비교합니다. 금액, 절약률, 측정 그래프를 만들지 마세요.`;
    case "news_signal":
      return `본문에 명시된 변경 대상과 영향 범위의 관계를 표현합니다. 속보 화면, 상승 곡선, 빛나는 장식은 쓰지 마세요.`;
    case "concept_map":
      return `발췌에 실제로 등장하는 요소 사이의 관계만 단순한 평면 개념도로 표현합니다. 주제와 관계없는 AI 구체나 서버 장식을 추가하지 마세요.`;
  }
}

// 고정 JPEG 품질과 리사이즈만 적용한다. 가장자리의 기존 브랜드 표시도 자르지 않는다.
export async function optimizeThumbnailImage(input: Buffer): Promise<Buffer> {
  return sharp(input)
    .rotate()
    .resize(1536, 1024, { fit: "contain", background: "#f5f3ee" })
    .jpeg({ quality: 90, progressive: true, mozjpeg: true, chromaSubsampling: "4:2:0" })
    .toBuffer();
}

// =================================
// 워터마크 — 모든 이미지에 JPEG로 적용
// =================================
// 모델 출력 크기 우하단에 브랜드명 텍스트 합성.
// SVG로 텍스트 만들어 sharp.composite로 오버레이.
function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function applyWatermark(input: Buffer): Promise<Buffer> {
  try {
    const meta = await sharp(input).metadata();
    const w = meta.width ?? 1024;
    const h = meta.height ?? 1024;

    // 워터마크 박스 — 우하단, 어두운 배경에 흰 텍스트로 가독성 확보
    const wmW = Math.round(w * 0.22);
    const wmH = Math.round(h * 0.055);
    const padX = Math.round(w * 0.025);
    const padY = Math.round(h * 0.025);
    const fontSize = Math.round(wmH * 0.55);

    const wmSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${wmW}" height="${wmH}" viewBox="0 0 ${wmW} ${wmH}">
  <rect x="0" y="0" width="${wmW}" height="${wmH}" fill="rgba(0,0,0,0.55)" rx="${wmH / 2}" ry="${wmH / 2}"/>
  <text x="50%" y="50%" font-family="sans-serif" font-size="${fontSize}" fill="#ffffff" font-weight="700" letter-spacing="1.5" text-anchor="middle" dominant-baseline="central">${escapeXml(blogBrand())}</text>
</svg>`;

    const wmBuf = await sharp(Buffer.from(wmSvg)).png().toBuffer();

    return await sharp(input)
      .composite([
        {
          input: wmBuf,
          left: w - wmW - padX,
          top: h - wmH - padY,
        },
      ])
      .jpeg({ quality: 90, progressive: true, mozjpeg: true })
      .withMetadata({ exif: {}, icc: undefined })
      .toBuffer();
  } catch (e) {
    console.warn("[thumbnails] 워터마크 실패, 원본 반환:", e);
    return input;
  }
}
