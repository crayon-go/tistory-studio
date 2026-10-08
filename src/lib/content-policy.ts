import { stripLeadingSummary } from "./markdown";

export const CONTENT_POLICY_VERSION = "2026-07-content-safety-v1";

export const CONTENT_POLICY = {
  title: { minChars: 24, preferredMinChars: 30, preferredMaxChars: 40, maxChars: 48 },
  meta: { publishMinChars: 80, preferredMinChars: 90, preferredMaxChars: 150, maxChars: 160 },
  // preferredMaxChars는 초안 프롬프트의 목표 분량 상한 (검사 게이트는 min/maxChars).
  // 4000 → 5500: 프롬프트는 2500~4000을 요구했지만 실제 산출은 4500~5500자에 몰려 있어
  // 지시와 현실이 어긋나 있었다. 실측 CTR은 3500~6500자 구간에서 유의한 차이가 없으므로
  // (중위 CTR 3500-4500 6.8%[n=6] / 4500-5500 5.1%[n=33] / 5500-6500 5.1%[n=13])
  // 분량은 CTR 레버가 아니다. 현실에 맞춰 상한만 올리고 하한은 유지한다.
  body: { minChars: 2500, preferredMaxChars: 5500, hardMinChars: 1200, maxChars: 8000 },
  experience: {
    requiresAuthorEvidence: true,
    rule: "1인칭 사용·측정·실패·성공 경험은 AUTHOR_EVIDENCE가 있을 때만 작성한다.",
  },
  evidence: {
    officialType: "OFFICIAL_SOURCE",
    authorType: "AUTHOR_EVIDENCE",
    rule: "가격·할당량·날짜·버전·소요시간·벤치마크는 구조화된 근거에 있는 값만 단정한다.",
  },
} as const;

export type EvidenceType =
  | typeof CONTENT_POLICY.evidence.officialType
  | typeof CONTENT_POLICY.evidence.authorType
  | "SYSTEM_CONTEXT";

export interface ContentEvidenceEntry {
  id: string;
  type: EvidenceType;
  source: string;
  sourceUrl: string | null;
  fact: string;
  excerpt?: string;
  retrievedAt: string;
}

export interface ContentEvidenceBundle {
  policyVersion: string;
  collectedAt: string;
  entries: ContentEvidenceEntry[];
}

export function parseEvidenceBundle(value: string | null | undefined): ContentEvidenceBundle | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<ContentEvidenceBundle>;
    if (!Array.isArray(parsed.entries) || typeof parsed.policyVersion !== "string") return null;
    return parsed as ContentEvidenceBundle;
  } catch {
    return null;
  }
}

export function composePublishMarkdown(
  bodyMd: string | null,
  metaDescription: string | null
): { markdown: string; body: string; meta: string; metaUsed: boolean } {
  const body = stripLeadingSummary(bodyMd ?? "");
  const meta = (metaDescription ?? "").trim();
  const metaUsed =
    meta.length >= CONTENT_POLICY.meta.publishMinChars &&
    meta.length <= CONTENT_POLICY.meta.maxChars &&
    !body.trimStart().startsWith(meta.slice(0, 20)) &&
    !restatesLead(meta, body);
  return {
    markdown: metaUsed ? `${meta}\n\n${body}` : body,
    body,
    meta,
    metaUsed,
  };
}

// 메타를 첫 문단으로 붙이면 본문 리드가 같은 답을 한 번 더 말하는 경우가 많았다.
// 앞 20자 비교로는 못 잡는다 — 모델이 같은 내용을 다른 어순으로 다시 쓴다. 2026-10 점검:
// 발행 글 46편의 첫 두 문단이 같은 말을 반복했고, 그중엔 클릭 1위 글도 있었다(검색 설명에도 그대로 노출).
// 메타 글자쌍의 절반 이상이 본문 첫 문단에 있으면 리드가 이미 그 역할을 하므로 메타를 붙이지 않는다.
const LEAD_RESTATEMENT_RATIO = 0.5;

function restatesLead(meta: string, body: string): boolean {
  const lead = firstProseParagraph(body);
  if (!lead) return false;
  const grams = (value: string) => {
    const compact = value.replace(/[*_`\[\]()]/g, "").replace(/\s+/g, "");
    const set = new Set<string>();
    for (let i = 0; i < compact.length - 1; i++) set.add(compact.slice(i, i + 2));
    return set;
  };
  const metaGrams = grams(meta);
  const leadGrams = grams(lead);
  if (metaGrams.size === 0) return false;
  let shared = 0;
  for (const gram of metaGrams) if (leadGrams.has(gram)) shared++;
  return shared / metaGrams.size >= LEAD_RESTATEMENT_RATIO;
}

function firstProseParagraph(body: string): string | null {
  for (const block of body.split(/\n\s*\n/)) {
    const text = block.trim();
    if (!text) continue;
    // 헤딩·목록·표·인용·코드·이미지로 시작하면 리드 문단이 아니다.
    if (/^(?:#|[-*+]\s|\d+[.)]\s|\||>|```|~~~|!\[)/.test(text)) return null;
    return text;
  }
  return null;
}
