// 메인 이미지 1장 생성:
//   - gpt-image-2로 먼저 시도 (10분 timeout)
//   - 타임아웃/에러 시 gpt-image-1.5로 폴백 (fallback 플래그로 구분)
//
// 이미지 1536×1024 (3:2 가로). 출력은 JPEG로 강제 (mozjpeg).
// AI 모델 출력에는 sanitize 단계(메타 strip + jitter resize + blur/sharpen + 양자화 표준화)를
// 적용해 SynthID·StableSignature 류 비가시 워터마크와 검출기 시그니처를 약화.
// 결과 우하단에 블로그 브랜드명(TISTORY_BLOG_BRAND) 가시 워터마크.

import sharp from "sharp";
import { validateThumbnailBuffer } from "./thumbnail-quality";
import { blogBrand } from "./brand";
import {
  type ThumbnailCandidate,
  type ThumbnailVisualBrief,
  type SlotKey,
  SLOT_DEFAULTS,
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
// gpt-image-1.5: 보통 30~60초/장. 안전 여유 2분.
const AZURE15_TIMEOUT = 120_000;
// gpt-image-2: preview라 큐 폭주 시 5~9분. 사용자 요청대로 10분.
const AZURE2_TIMEOUT = 600_000;
export const THUMBNAIL_PROMPT_VERSION = "thumbnail-prompt-v2";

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
  if (!SLOT_DEFINITIONS.some((slot) => slot.key === key)) {
    return { key, status: "failed", error: `unknown slot key: ${key}` };
  }
  try {
    const candidate = await generateSlotImage(key, draft, signal);
    if (!candidate) return { key, status: "failed", error: "생성 실패" };
    return { key, status: "done", candidate };
  } catch (err) {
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
  for (const slot of SLOT_DEFINITIONS) {
    signal?.throwIfAborted();
    yield await generateOneSlot(slot.key, draft, signal);
  }
}

// gpt-image-2 우선 시도 → 타임아웃/에러 시 gpt-image-1.5 폴백.
// 폴백으로 생성된 경우 candidate.fallback = true.
async function generateSlotImage(
  key: SlotKey,
  draft: DraftContext,
  signal?: AbortSignal
): Promise<GeneratedThumbnailCandidate | null> {
  let fallbackReason = "gpt-image-2 unavailable";
  try {
    const primary = await generateAzureImage(draft, "2", signal, key);
    if (primary) return primary;
    // null = 환경변수 미설정 등. 폴백 시도해도 동일하게 null일 가능성이 크지만 시도.
  } catch (err) {
    // 사용자가 직접 취소한 경우는 폴백하지 않고 그대로 전파.
    if (signal?.aborted) throw err;
    fallbackReason = err instanceof Error ? err.message : String(err);
    console.warn(`[thumbnails] gpt-image-2 실패(${key}), gpt-image-1.5로 폴백:`, err);
  }

  const fallback = await generateAzureImage(draft, "1.5", signal, key);
  if (!fallback) return null;
  return { ...fallback, fallback: true, fallbackReason: fallbackReason.slice(0, 300) };
}

// =================================
// Azure OpenAI (1.5 / 2 공통, 두 슬롯 같은 프롬프트로 호출)
// =================================
async function generateAzureImage(
  draft: DraftContext,
  version: "1.5" | "2",
  signal?: AbortSignal,
  slotKey: SlotKey = "main"
): Promise<GeneratedThumbnailCandidate | null> {
  const endpointRaw = process.env.AZURE_OPENAI_ENDPOINT;
  const key = process.env.AZURE_OPENAI_API_KEY;
  if (!endpointRaw || !key) return null;

  const endpoint = endpointRaw.replace(/\/$/, "");
  const isV1 = /\/openai\/v1$/.test(endpoint);
  const apiVersion = process.env.AZURE_OPENAI_API_VERSION ?? "2025-04-01-preview";
  const deployment =
    version === "2"
      ? process.env.AZURE_OPENAI_DEPLOYMENT_2 ?? "gpt-image-2"
      : process.env.AZURE_OPENAI_DEPLOYMENT_15 ??
        process.env.AZURE_OPENAI_DEPLOYMENT ??
        "gpt-image-1.5";

  const timeoutMs = version === "2" ? AZURE2_TIMEOUT : AZURE15_TIMEOUT;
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

  const MAX_ATTEMPTS = version === "2" ? 1 : 2;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "api-key": key },
      body,
      signal: timeoutSignal(timeoutMs, signal),
    });

    if (res.status === 429 && attempt < MAX_ATTEMPTS) {
      await new Promise((r) => setTimeout(r, 8000));
      continue;
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }

    const data = (await res.json()) as { data?: { b64_json?: string; url?: string }[] };
    const item = data.data?.[0];
    if (!item) throw new Error("응답에 이미지 데이터 없음");

    let pngBuf: Buffer;
    if (item.b64_json) {
      pngBuf = Buffer.from(item.b64_json, "base64");
    } else if (item.url) {
      const img = await fetch(item.url, { signal: timeoutSignal(FETCH_TIMEOUT, signal) });
      pngBuf = Buffer.from(await img.arrayBuffer());
    } else {
      throw new Error("응답에 b64_json/url 모두 없음");
    }

    signal?.throwIfAborted();
    const sanitized = await sanitizeAiTraces(pngBuf);
    const watermarked = await applyWatermark(sanitized);
    try {
      const validation = await validateThumbnailBuffer(watermarked);

      return {
        id: `azure-${version}-${slotKey}-${Math.random().toString(36).slice(2, 8)}`,
        source: version === "2" ? "azure-openai-2" : "azure-openai-1.5",
        modelTag: version === "2" ? "gpt-image-2" : "gpt-image-1.5",
        buffer: watermarked,
        ext: "jpg",
        contentHash: validation.sha256,
        promptVersion: THUMBNAIL_PROMPT_VERSION,
        brief,
        altText: brief.altText,
        validation,
      };
    } catch (error) {
      if (attempt < MAX_ATTEMPTS) {
        console.warn(`[thumbnails] gpt-image-${version} 검증 실패, 재시도:`, error);
        continue;
      }
      throw error;
    }
  }
  return null;
}

// =================================
// 이미지 생성 프롬프트 — CTR/모바일 카드 최적화
// =================================
export function buildPrompt(
  draft: DraftContext,
  brief: ThumbnailVisualBrief = buildVisualBrief(draft),
  slotKey: SlotKey = "main"
): string {
  const concept = chooseThumbnailConcept(draft);
  const role = slotRole(slotKey);
  return [
    slotKey === "main"
      ? `한국어 IT/AI 블로그 "${blogBrand()}"의 대표 썸네일을 만드세요.`
      : `한국어 IT/AI 블로그 "${blogBrand()}"의 본문 삽화를 만드세요.`,
    slotKey === "main"
      ? `목표는 검색 결과/티스토리 카드에서 클릭하고 싶게 만드는 것입니다.`
      : `목표는 긴 글을 읽는 독자가 중간에 이탈하지 않게 흐름을 끊어주는 것입니다.`,
    ``,
    `[글 정보]`,
    `- 제목: ${draft.title}`,
    `- 핵심 키워드: ${draft.keyword ?? "제목에서 자연스럽게 추출"}`,
    `- 카테고리: ${draft.category}`,
    `- 썸네일 콘셉트: ${conceptLabel(concept)}`,
    `- 이 이미지의 역할: ${role.purpose}`,
    ``,
    `[검증된 시각 브리프]`,
    `- 주 피사체: ${brief.subject}`,
    `- 독자에게 전달할 약속: ${brief.readerPromise}`,
    `- 구도: ${brief.composition}`,
    `- 근거가 있는 맥락: ${brief.visualEvidence.join(" / ") || "제목과 본문의 핵심 개념"}`,
    `- 접근성 설명: ${brief.altText}`,
    ``,
    `[시각 방향]`,
    conceptVisualGuide(concept),
    role.visualDirection,
    ``,
    `[필수 조건]`,
    `- 1536x1024, 3:2 가로형. 모바일 카드에서도 중앙 오브젝트가 잘 보여야 합니다.`,
    `- 큰 오브젝트 1개 + 보조 요소 2개 이하. 복잡한 배경 금지.`,
    `- 이미지 안에 텍스트를 전혀 생성하지 마세요. 한글·영문·문자·숫자·가격·날짜·코드·URL을 모두 금지합니다.`,
    `- 값이 표시된 차트·그래프·표·계기판을 만들지 마세요. 텍스트처럼 보이는 가짜 글자도 금지합니다.`,
    `- 브랜드 로고, 회사 상표, 실제 또는 유사 제품 UI, 화면 캡처를 만들지 마세요.`,
    `- 사람의 얼굴, 유명인, 자격 증명, API 키, 비밀번호, 인증서, 공식 인장을 만들지 마세요.`,
    `- 다음 금지 요소를 반드시 피하세요: ${brief.prohibited.join(", ")}.`,
    `- 과장된 수익 보장, 공포 조장, 선정적 표현 금지.`,
    `- 고대비, 선명한 실루엣, 넉넉한 여백, 테크 블로그다운 세련된 느낌.`,
    // 한 글에 4장이 함께 실리므로, 슬롯끼리 그림이 겹치면 같은 이미지를 네 번
    // 넣은 것처럼 보인다. 슬롯별로 구도·색을 명시적으로 갈라놓는다.
    `- 이 글에는 다른 삽화도 함께 실립니다. 지정된 구도(${role.label})를 지켜 다른 삽화와 겹치지 않게 만드세요.`,
    role.palette,
  ].join("\n");
}

// 슬롯별 시각 역할.
//
// 4장이 한 글에 실리므로 각자 다른 그림이어야 한다. main은 클릭을 받는 대표 이미지,
// body1·body2는 본문 흐름을 끊어주는 삽화, outro는 마무리 톤이다.
function slotRole(slotKey: SlotKey): {
  label: string;
  purpose: string;
  visualDirection: string;
  palette: string;
} {
  switch (slotKey) {
    case "main":
      return {
        label: "대표 이미지 · 정면 중앙 구도",
        purpose: "검색 결과와 블로그 카드에서 클릭을 유도하는 대표 이미지",
        visualDirection:
          "주 피사체를 화면 중앙에 크게 배치한 정면 구도. 첫눈에 주제가 읽히도록 가장 단순하고 강한 실루엣으로 만듭니다.",
        palette: "- 색조: 파랑·청록 중심의 선명한 톤.",
      };
    case "body1":
      return {
        label: "본문 삽화 1 · 과정/단계 구도",
        purpose: "글 앞부분에서 개념이나 준비 과정을 보여주는 본문 삽화",
        visualDirection:
          "왼쪽에서 오른쪽으로 흐르는 단계적 구도. 여러 요소가 순서대로 이어지는 흐름을 추상 도형으로 표현합니다. 대표 이미지와 달리 중앙 집중형 구도를 피합니다.",
        palette: "- 색조: 보라·남색 중심의 차분한 톤.",
      };
    case "body2":
      return {
        label: "본문 삽화 2 · 대비/분기 구도",
        purpose: "글 중반에서 비교·선택·차이를 보여주는 본문 삽화",
        visualDirection:
          "화면을 좌우 또는 상하로 나눈 대비 구도. 두 가지 상태나 선택지를 나란히 놓아 차이가 보이게 합니다. 앞의 삽화들과 다른 형태 언어를 씁니다.",
        palette: "- 색조: 청록·주황이 대비되는 톤.",
      };
    case "outro":
      return {
        label: "마무리 삽화 · 정리/완료 구도",
        purpose: "글 마지막에서 정리된 상태나 다음 단계를 보여주는 삽화",
        visualDirection:
          "정돈되고 완성된 상태를 넓은 여백과 함께 표현합니다. 체크 표시나 정리된 블록처럼 마무리 느낌을 주되, 앞의 세 장과 구도가 겹치지 않게 합니다.",
        palette: "- 색조: 초록·민트 중심의 밝고 안정된 톤.",
      };
  }
}

export function buildVisualBrief(
  draft: DraftContext,
  slotKey: SlotKey = "main"
): ThumbnailVisualBrief {
  const concept = chooseThumbnailConcept(draft);
  const sections = extractVerifiedBodySignals(draft.bodyFull);
  const evidence = [...(draft.evidence ?? []), ...sections.facts]
    .map((value) => cleanBriefText(value).slice(0, 240))
    .filter(Boolean)
    .filter((value, index, values) => values.indexOf(value) === index)
    .slice(0, 3);
  const subject = cleanBriefText(draft.title).slice(0, 100);
  const readerPromise = sections.headings[0]
    ? `${sections.headings[0]}에 관한 핵심 흐름을 한눈에 이해한다`
    : `${subject}의 핵심 개념을 한눈에 이해한다`;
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
    altText: slotAltText(subject, sections.headings, slotKey),
  };
}

// 슬롯별 alt 텍스트.
//
// 4장이 같은 alt를 쓰면 이미지 검색에서 중복 시그널이 된다. 본문 슬롯은 해당 위치의
// H2 제목을 끌어와 서로 다른 설명을 만든다.
function slotAltText(subject: string, headings: string[], slotKey: SlotKey): string {
  const scoped = (index: number) => headings[index] ?? subject;
  const text =
    slotKey === "main"
      ? `${subject}의 핵심 개념을 단순한 테크 일러스트로 표현한 대표 이미지`
      : slotKey === "body1"
        ? `${scoped(0)} 단계를 순서대로 표현한 설명 삽화`
        : slotKey === "body2"
          ? `${scoped(1)}의 차이를 좌우로 비교한 설명 삽화`
          : `${subject} 적용을 마친 상태를 정리해 표현한 마무리 삽화`;
  return text.slice(0, 120);
}

function extractVerifiedBodySignals(body: string): { headings: string[]; facts: string[] } {
  const withoutCode = body.replace(/```[\s\S]*?```/g, " ");
  const headings = [...withoutCode.matchAll(/^#{2,3}\s+(.+)$/gm)]
    .map((match) => cleanBriefText(match[1]).slice(0, 100))
    .filter(Boolean)
    .slice(0, 3);
  const facts = withoutCode
    .split(/\n\s*\n/)
    .map((line) => cleanBriefText(line).slice(0, 240))
    .filter((line) => line.length >= 30 && !/^[-*>#|]/.test(line))
    .slice(0, 3);
  return { headings, facts };
}

function cleanBriefText(value: string): string {
  return value
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[`*_#[\]|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function chooseThumbnailConcept(draft: Pick<DraftContext, "title" | "keyword" | "category">): ThumbnailConcept {
  const text = `${draft.title} ${draft.keyword ?? ""} ${draft.category}`;
  if (/(오류|에러|안됨|해결|권한|command not found|permission denied|failed|not working)/i.test(text)) {
    return "problem_fix";
  }
  if (/(가격|비용|요금|유료|무료|절약|할인|구독)/i.test(text)) return "cost";
  if (/(비교|vs|차이|대안|추천)/i.test(text)) return "comparison";
  if (/(출시|공개|업데이트|정책|뉴스|일정|컨퍼런스)/i.test(text)) return "news_signal";
  return "concept_map";
}

export function summarizeBodyForThumbnail(body: string, maxChars = 900): string {
  const cleaned = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/\|/g, " ")
    .replace(/\[[ xX]\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars).trim()}...` : cleaned;
}

function conceptLabel(concept: ThumbnailConcept): string {
  switch (concept) {
    case "problem_fix":
      return "문제 해결형: 막힌 화면, 경고 신호, 해결 체크를 시각화";
    case "comparison":
      return "비교형: 양쪽 선택지와 중앙 판단 포인트를 시각화";
    case "cost":
      return "비용형: 토큰/영수증/그래프/절약 화살표를 시각화";
    case "news_signal":
      return "시의성형: 속보 카드, 캘린더, 신호등, 상승 흐름을 시각화";
    case "concept_map":
      return "개념도형: 추상적인 기술 구조를 쉽게 이해되는 다이어그램으로 시각화";
  }
}

function conceptVisualGuide(concept: ThumbnailConcept): string {
  switch (concept) {
    case "problem_fix":
      return `깨진 터미널/설정 패널을 추상적으로 표현하고, 오른쪽에는 초록 체크 또는 복구된 흐름을 배치합니다. 빨강 경고와 파랑 해결 톤을 대비시킵니다.`;
    case "comparison":
      return `좌우 2분할 구도에 서로 다른 추상 도구 블록을 두고, 중앙에 선택/분기 아이콘을 배치합니다. 승패보다 판단 기준이 보이게 합니다.`;
    case "cost":
      return `토큰 조각, 간단한 비용 그래프, 내려가는 화살표, 계산기 느낌의 오브젝트를 배치합니다. 돈다발이나 과장된 수익 이미지는 피합니다.`;
    case "news_signal":
      return `캘린더, 알림 신호, 상승 라인, 새 기능을 암시하는 빛나는 카드 형태로 구성합니다. 뉴스 썸네일처럼 선명하되 자극적이지 않게 만듭니다.`;
    case "concept_map":
      return `중앙의 추상 AI/서버 오브젝트에서 3개의 선이 뻗는 단순 다이어그램 구도. 어려운 개념을 한눈에 이해시키는 인포그래픽 느낌으로 만듭니다.`;
  }
}

// =================================
// AI 흔적 제거 (sanitize) — Azure OpenAI 출력에만 적용
// =================================
// 목적:
//  1. EXIF/XMP/IPTC 등 메타데이터 완전 제거 (AI 도구명·C2PA·소프트웨어 태그)
//  2. 매우 약한 가우시안 블러 + 샤프닝 → 픽셀 통계 분포 재구성
//     (AI 검출기는 고주파 노이즈 패턴·DCT 잔여값을 본다)
//  3. 미세 가우시안 노이즈 + 1픽셀 픽셀 시프트(crop+resize)로
//     원 모델의 픽셀 격자 정렬 흔적 깨뜨림
//  4. JPEG mozjpeg 88~91 랜덤 품질 → 양자화 테이블 표준화
//  5. SynthID·StableSignature 류 비가시 워터마크는 주파수 도메인에 박혀있음 →
//     공간 도메인의 블러+노이즈+resample 조합이 가장 효과적인 일반 회피책
async function sanitizeAiTraces(input: Buffer): Promise<Buffer> {
  const meta = await sharp(input).metadata();
  const w = meta.width ?? 1536;
  const h = meta.height ?? 1024;

  // 1) 1픽셀 시프트(crop + resize)로 픽셀 격자 재정렬 → DCT 8×8 블록 정렬 깨기
  const jitterX = Math.random() < 0.5 ? 0 : 1;
  const jitterY = Math.random() < 0.5 ? 0 : 1;
  const cropW = w - jitterX;
  const cropH = h - jitterY;

  // 2) 약한 블러 + 샤프닝 → 고주파 시그니처 재구성
  const sigmaBlur = 0.4 + Math.random() * 0.3; // 0.4 ~ 0.7
  const sigmaSharp = 0.6 + Math.random() * 0.4; // 0.6 ~ 1.0

  // 3) 밝기/채도 ±1~2% modulate — 픽셀 통계 분포 흔들기 (SynthID 류 통계 워터마크 약화)
  //    인지 한계(JND) 미만이라 시각 품질 손실 없음.
  const brightness = 0.985 + Math.random() * 0.03; // 0.985 ~ 1.015
  const saturation = 0.985 + Math.random() * 0.03;

  // 1차 인코드 — q88~91 mozjpeg + 4:2:0
  const firstPass = await sharp(input, { failOn: "none" })
    .extract({ left: jitterX, top: jitterY, width: cropW, height: cropH })
    .resize(w, h, { kernel: "lanczos3" })
    .modulate({ brightness, saturation })
    .blur(sigmaBlur)
    .sharpen({ sigma: sigmaSharp, m1: 0.5, m2: 2 })
    .withMetadata({ exif: {}, icc: undefined })
    .jpeg({
      quality: 88 + Math.floor(Math.random() * 4),
      progressive: true,
      mozjpeg: true,
      chromaSubsampling: "4:2:0",
    })
    .toBuffer();

  // 4) 2차 round-trip — 디코드 후 다시 mozjpeg 인코드.
  //    LSB·DCT 잔여 신호(StableSignature 류)는 1차 양자화에서 살아남는 경우가 있어
  //    한 번 더 양자화하면 사실상 완전 소실. 화질 손실은 인지 불가 수준.
  const secondPass = await sharp(firstPass, { failOn: "none" })
    .withMetadata({ exif: {}, icc: undefined })
    .jpeg({
      quality: 88 + Math.floor(Math.random() * 4),
      progressive: true,
      mozjpeg: true,
      chromaSubsampling: "4:2:0",
    })
    .toBuffer();

  return secondPass;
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

function timeoutSignal(timeoutMs: number, parent?: AbortSignal): AbortSignal {
  if (!parent) return AbortSignal.timeout(timeoutMs);
  if (parent.aborted) return parent;
  return AbortSignal.any([parent, AbortSignal.timeout(timeoutMs)]);
}
