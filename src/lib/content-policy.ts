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
    !body.trimStart().startsWith(meta.slice(0, 20));
  return {
    markdown: metaUsed ? `${meta}\n\n${body}` : body,
    body,
    meta,
    metaUsed,
  };
}
