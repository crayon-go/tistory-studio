import { auditContentSafety } from "./content-safety";
import { CONTENT_POLICY, CONTENT_POLICY_VERSION, composePublishMarkdown, parseEvidenceBundle } from "./content-policy";

export type ContentQualityLevel = "ok" | "warn" | "block";

// AI 양산글 시그니처 표현 — DRAFT_SYSTEM_PROMPT의 금지 목록과 동기 유지.
// humanize가 롤백돼 원본이 그대로 나가는 케이스를 LLM 호출 없이 잡는 안전망.
const AI_SIGNATURE_PATTERNS: RegExp[] = [
  /결론적으로/g,
  /정리하자면/g,
  /인 것입니다/g,
  /라고 할 수 있습니다/g,
  /아래와 같습니다/g,
  /다음과 같이/g,
  /위와 같이/g,
  /이 단계에서는/g,
  /다음 단계로는/g,
  /여러 가지가 있습니다/g,
  /시작일 뿐입니다/g,
  /어렵지 않습니다/g,
];

// 무언어 펜스 블록(다이어그램·도식)의 모바일 한 화면 폭 — 한글 2·영문 1로 계산.
const DIAGRAM_MAX_WIDTH = 44;
// 모바일 가독성 문단 길이 상한 (프롬프트 지시는 150자, 게이트는 여유를 두고 250자)
const PARAGRAPH_MAX_CHARS = 250;

function countAiSignatures(text: string): { count: number; samples: string[] } {
  let count = 0;
  const samples: string[] = [];
  for (const re of AI_SIGNATURE_PATTERNS) {
    const matches = text.match(re);
    if (matches) {
      count += matches.length;
      if (samples.length < 3) samples.push(matches[0]);
    }
  }
  return { count, samples };
}

// 펜스 블록 밖의 본문 문단 중 상한 초과 개수
function countLongParagraphs(markdown: string): number {
  const withoutFences = markdown.replace(/```[\s\S]*?```/g, "");
  return withoutFences
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith("#") && !p.startsWith("|") && !p.startsWith(">") && !p.startsWith("-"))
    .filter((p) => p.replace(/\s+/g, " ").length > PARAGRAPH_MAX_CHARS).length;
}

// 무언어 펜스 블록(다이어그램)의 최대 표시 폭 (한글=2, 그 외=1)
function maxDiagramWidth(markdown: string): number {
  const lines = markdown.split("\n");
  let inBlock = false;
  let lang = "";
  let max = 0;
  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      if (inBlock) inBlock = false;
      else {
        lang = line.trim().slice(3).trim();
        inBlock = true;
      }
      continue;
    }
    if (!inBlock || lang) continue;
    const width = [...line].reduce((n, ch) => n + (/[가-힣]/.test(ch) ? 2 : 1), 0);
    if (width > max) max = width;
  }
  return max;
}

export interface ContentQualityCheck {
  area: "title" | "lead" | "structure" | "body" | "tags" | "links" | "evidence";
  label: string;
  level: ContentQualityLevel;
  detail: string;
}

export interface ContentQualityInput {
  title: string;
  body_md: string | null;
  tags: string | null;
  meta_description: string | null;
  keyword: string | null;
  content_policy_version?: string | null;
  evidence_bundle?: string | null;
  collection_errors?: string | null;
  quality_state?: string | null;
}

export function contentQualityChecks(input: ContentQualityInput): ContentQualityCheck[] {
  const body = input.body_md ?? "";
  const composed = composePublishMarkdown(body, input.meta_description);
  const bodyForPublish = composed.body.trim();
  const finalMarkdown = composed.markdown.trim();
  const lead = firstParagraph(finalMarkdown);
  const tags = splitTags(input.tags ?? "");
  const h2 = (bodyForPublish.match(/^##\s+/gm) ?? []).length;
  const h3 = (bodyForPublish.match(/^###\s+/gm) ?? []).length;
  const tableCount = (bodyForPublish.match(/^\|[-:| ]+\|$/gm) ?? []).length;
  const checklistCount = (bodyForPublish.match(/^- \[[ xX]\]/gm) ?? []).length;
  const codeBlockCount = Math.floor((bodyForPublish.match(/```/g) ?? []).length / 2);
  const hasRelated = bodyForPublish.includes("## 함께 보면 좋은 글");
  const startsWithSummary = /^\s*>/.test(body);

  const checks: ContentQualityCheck[] = [];
  const evidence = parseEvidenceBundle(input.evidence_bundle);
  checks.push({
    area: "evidence",
    label: "근거 감사 정책",
    level: input.content_policy_version === CONTENT_POLICY_VERSION ? "ok" : "warn",
    detail: input.content_policy_version === CONTENT_POLICY_VERSION
      ? `${CONTENT_POLICY_VERSION} · 근거 ${evidence?.entries.length ?? 0}개`
      : "신규 근거 감사 정책 이전 초안 · 새 안전 항목은 경고로만 표시",
  });
  if (input.content_policy_version === CONTENT_POLICY_VERSION) {
    const publishable = input.quality_state === "PASSED" || input.quality_state === "PASSED_WITH_WARNINGS";
    checks.push({
      area: "evidence",
      label: "최종 품질 상태",
      level: publishable ? "ok" : "block",
      detail: input.quality_state ?? "BLOCK",
    });
  }
  checks.push({
    area: "title",
    label: "제목 길이",
    level: input.title.length >= CONTENT_POLICY.title.minChars && input.title.length <= CONTENT_POLICY.title.maxChars ? "ok" : "warn",
    detail: `${input.title.length}자`,
  });
  // 실측 중위 CTR 최하위 제목이 전부 "…정리/총정리/가이드"로 끝났다(2.8%, n=30).
  // 같은 증상형인데 "Claude Code Permission denied 오류 해결법" 15.0% vs
  // "ChatGPT 로그인 안 될 때 원인별 해결법 총정리" 3.0% — 꼬리말이 갈랐다.
  // 주제 단계(topic-suggestion-policy)에서 이미 떼지만 초안 제목에서 되살아나는 걸 잡는다.
  const fillerTail = input.title.trim().match(/(완전정리|총정리|정리|가이드|알아보기|한눈에 보기)$/);
  checks.push({
    area: "title",
    label: "제목 꼬리말",
    level: fillerTail ? "warn" : "ok",
    detail: fillerTail ? `"${fillerTail[1]}"로 끝남 · 실측 CTR 최하위 형태` : "정보나열형 꼬리말 없음",
  });
  // 제목·리드 둘 다 키워드가 없으면 검색 유입 자체가 막히므로 block.
  // 한쪽에만 있으면 warn (사람이 의도적으로 뺀 경우 허용).
  const titleHasKeyword = keywordAppears(input.title, input.keyword);
  const leadHasKeyword = keywordAppears(lead, input.keyword);
  checks.push({
    area: "title",
    label: "제목 키워드",
    level: titleHasKeyword ? "ok" : leadHasKeyword ? "warn" : "block",
    detail: input.keyword
      ? titleHasKeyword
        ? `키워드: ${input.keyword}`
        : leadHasKeyword
          ? `제목에 없음 (리드에는 있음): ${input.keyword}`
          : `제목·리드 모두 키워드 없음: ${input.keyword}`
      : "키워드 없음",
  });
  checks.push({
    area: "lead",
    label: "메타 설명",
    level:
      composed.meta.length === 0
        ? input.content_policy_version === CONTENT_POLICY_VERSION ? "block" : "warn"
        : composed.meta.length > CONTENT_POLICY.meta.maxChars
          ? input.content_policy_version === CONTENT_POLICY_VERSION ? "block" : "warn"
          : composed.metaUsed
            ? "ok"
            : "warn",
    detail: `${composed.meta.length}자 · ${composed.metaUsed ? "최종 리드에 사용" : "본문 리드 사용"}`,
  });
  checks.push({
    area: "lead",
    label: "리드 문단",
    level: lead.length >= 80 && lead.length <= 260 && !startsWithSummary ? "ok" : startsWithSummary ? "block" : "warn",
    detail: startsWithSummary ? "TL;DR 인용문 잔존" : `${lead.length}자`,
  });
  checks.push({
    area: "lead",
    label: "리드 키워드",
    level: leadHasKeyword ? "ok" : "warn",
    detail: input.keyword ? `키워드: ${input.keyword}` : "키워드 없음",
  });
  checks.push({
    area: "structure",
    label: "H2 구조",
    level: h2 >= 4 && h2 <= 7 ? "ok" : h2 === 0 ? "block" : "warn",
    detail: `H2 ${h2}개 · H3 ${h3}개`,
  });
  checks.push({
    area: "body",
    label: "본문 길이",
    level:
      bodyForPublish.length >= CONTENT_POLICY.body.minChars && bodyForPublish.length <= CONTENT_POLICY.body.maxChars
        ? "ok"
        : bodyForPublish.length < CONTENT_POLICY.body.hardMinChars
          ? "block"
          : "warn",
    detail: `${bodyForPublish.length.toLocaleString()}자`,
  });
  // 시각 요소 0개는 글덩어리 = 체류시간·가독성에 치명적이라 block. 1개면 warn.
  // AI 생성 이미지는 발행 시 삽입되므로 여기 본문에는 없다 — 표·체크·코드만 센다.
  const visualCount = tableCount + checklistCount + codeBlockCount;
  checks.push({
    area: "body",
    label: "시각 요소",
    level: visualCount >= 2 ? "ok" : visualCount === 1 ? "warn" : "block",
    detail: `표 ${tableCount} · 체크 ${checklistCount} · 코드 ${codeBlockCount}`,
  });
  // 삽화 자리 — 발행 시 이미지 4장이 첫 문단 뒤와 H2 경계에 들어간다.
  // H2가 2개 이하면 후보 경계가 없어 생성한 삽화가 버려진다 (insertImagesIntoBody).
  checks.push({
    area: "structure",
    label: "삽화 삽입 자리",
    level: h2 >= 4 ? "ok" : "warn",
    detail: h2 >= 4 ? `H2 ${h2}개 · 삽화 3장 분산 가능` : `H2 ${h2}개 · 삽화 일부가 삽입되지 않음`,
  });
  // 태그 7개 이상은 스팸 시그널이므로 block. 3개 이하·형식 위반은 warn.
  const tagsFormatOk = tags.every((tag) => tag.length <= 20 && !/[#/@&]/.test(tag));
  checks.push({
    area: "tags",
    label: "태그 품질",
    level:
      tags.length >= 7
        ? "block"
        : tags.length >= 4 && tags.length <= 6 && tagsFormatOk
          ? "ok"
          : "warn",
    detail: `${tags.length}개${tagsFormatOk ? "" : " · 형식 위반"}`,
  });
  checks.push({
    area: "links",
    label: "내부 링크",
    level: hasRelated ? "ok" : "warn",
    detail: hasRelated ? "관련글 블록 있음" : "관련글 블록 없음",
  });

  // AI 시그니처 표현 — humanize 롤백 안전망. 3회 이상이면 warn, 6회 이상이면 block.
  const signature = countAiSignatures(bodyForPublish);
  checks.push({
    area: "body",
    label: "AI 시그니처 표현",
    level: signature.count >= 6 ? "block" : signature.count >= 3 ? "warn" : "ok",
    detail:
      signature.count === 0
        ? "없음"
        : `${signature.count}회 (${signature.samples.join(", ")} 등)`,
  });

  // 모바일 가독성 — 250자 초과 문단
  const longParas = countLongParagraphs(bodyForPublish);
  checks.push({
    area: "body",
    label: "문단 길이",
    level: longParas === 0 ? "ok" : "warn",
    detail: longParas === 0 ? "전 문단 250자 이내" : `250자 초과 문단 ${longParas}개`,
  });

  // 모바일 가독성 — 무언어 펜스 블록(다이어그램) 폭
  const diagramWidth = maxDiagramWidth(bodyForPublish);
  checks.push({
    area: "body",
    label: "다이어그램 폭",
    level: diagramWidth <= DIAGRAM_MAX_WIDTH ? "ok" : "warn",
    detail: diagramWidth === 0 ? "다이어그램 없음" : `최대 ${diagramWidth}자 (기준 ${DIAGRAM_MAX_WIDTH})`,
  });

  const safety = auditContentSafety({
    title: input.title,
    metaDescription: input.meta_description,
    bodyMd: body,
    finalLead: lead,
    evidenceBundle: input.evidence_bundle,
    collectionErrors: input.collection_errors,
    strict: input.content_policy_version === CONTENT_POLICY_VERSION,
  });
  for (const finding of safety.findings) {
    checks.push({
      area: finding.area,
      label: safetyLabel(finding.code),
      level: finding.level,
      detail: `${finding.detail}${finding.sample ? ` · ${finding.sample}` : ""}`,
    });
  }
  const collectionErrors = parseStringArray(input.collection_errors);
  if (input.content_policy_version === CONTENT_POLICY_VERSION && collectionErrors.length > 0) {
    checks.push({
      area: "evidence",
      label: "근거 수집",
      level: "warn",
      detail: `${collectionErrors.length}개 오류 · ${collectionErrors[0]}`,
    });
  }

  return checks;
}

function safetyLabel(code: string): string {
  const labels: Record<string, string> = {
    critical_official_evidence_incomplete: "필수 근거 수집",
    unsupported_experience: "경험 근거",
    unsupported_price: "가격 근거",
    unsupported_version: "버전 근거",
    unsupported_date: "날짜 근거",
    unsupported_timing: "시간 근거",
    unsupported_quota: "할당량 근거",
    unsupported_benchmark: "벤치마크 근거",
    unsupported_frequency: "빈도 근거",
    unsupported_generalization: "일반화 근거",
    unsupported_title_count: "제목 개수 약속",
    unsupported_title_timing: "제목 시간 약속",
    unsupported_title_freshness: "제목 최신성",
    unsupported_title_commercial: "제목 가격 약속",
    repeated_filler: "반복 문단",
    malformed_fence: "코드 펜스",
    title_meta_alignment: "제목·메타 정렬",
    title_lead_alignment: "제목·리드 정렬",
    title_conclusion_alignment: "제목·결론 정렬",
    task_flow_diagnosis: "진단 흐름",
    task_flow_isolation: "격리 순서",
    task_flow_verification: "성공 확인",
    task_flow_rollback: "롤백 절차",
    task_flow_backup: "백업 절차",
    task_flow_platform: "플랫폼 절차",
    comparison_axes_missing: "비교 축",
    comparison_official_evidence_missing: "비교 공식 근거",
    update_current_source_missing: "업데이트 공식 출처",
    update_current_version_missing: "업데이트 버전 근거",
    current_claim_official_evidence_missing: "핵심 최신성 근거",
  };
  return labels[code] ?? code;
}

function parseStringArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [value];
  }
}

function firstParagraph(markdown: string): string {
  const paragraphs = markdown
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith("#") && !part.startsWith("!") && !part.startsWith("|"));
  return (paragraphs[0] ?? "").replace(/[`*_~]/g, "").trim();
}

function keywordAppears(text: string, keyword: string | null): boolean {
  if (!keyword) return true;
  const tokens = keyword.toLowerCase().split(/\s+/).filter((token) => token.length >= 2);
  const target = text.toLowerCase();
  if (target.includes(keyword.toLowerCase())) return true;
  return tokens.length > 0 && tokens.some((token) => target.includes(token));
}

function splitTags(tags: string): string[] {
  return tags.split(",").map((tag) => tag.trim()).filter(Boolean);
}
