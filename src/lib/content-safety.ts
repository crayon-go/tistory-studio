import {
  CONTENT_POLICY_VERSION,
  parseEvidenceBundle,
  type ContentEvidenceBundle,
} from "./content-policy";

export type ContentSafetyLevel = "warn" | "block";
export type ContentQualityState =
  | "BLOCK"
  | "PASSED"
  | "PASSED_WITH_WARNINGS"
  | "RESEARCH_REQUIRED"
  | "REJECTED";

export type RepairStrategy =
  | "remove_or_soften"
  | "remove_persona"
  | "retitle"
  | "rewrite_section"
  | "complete_task_flow"
  | "fetch_official_source"
  | "regenerate_image"
  | "research_required"
  | "reject";

export interface ContentSafetyFinding {
  code: string;
  level: ContentSafetyLevel;
  area: "title" | "lead" | "structure" | "body" | "evidence";
  detail: string;
  sample?: string;
}

export interface ContentSafetyAudit {
  policyVersion: string;
  strict: boolean;
  findings: ContentSafetyFinding[];
  qualityState: ContentQualityState;
  auditedAt: string;
}

interface AuditInput {
  title: string;
  metaDescription: string | null;
  bodyMd: string | null;
  finalLead: string;
  evidenceBundle?: string | ContentEvidenceBundle | null;
  strict?: boolean;
  auditedAt?: string;
}

const EMPIRICAL_FIRST_PERSON_PATTERNS = [
  /(?<![\p{L}\p{N}_])(?:저는|제가|저도|제\s*경험(?:상|으로)?)\s*.{0,80}?(?:써\s*보|사용|설치|실행|측정|확인|테스트|겪|막혔|실패|성공|해결|걸렸|시도|바꿨|만들었|헷갈렸|발견|느꼈|알게)/gu,
  /직접\s*.{0,30}?(?:써\s*봤|사용해?\s*봤|설치해?\s*봤|실행해?\s*봤|측정했|확인했|테스트했|겪었|막혔|실패했|성공했|해결했|걸렸|시도했|바꿨|만들었|발견했|느꼈)/g,
];
const HIGH_RISK_PATTERNS: Array<{ code: string; label: string; re: RegExp }> = [
  { code: "unsupported_price", label: "가격", re: /(?:[$₩]\s?\d[\d,.]*|\d[\d,.]*\s?(?:원|달러|USD|만원))(?:\s*(?:대|부터|이상|이하))?/gi },
  { code: "unsupported_version", label: "버전", re: /\b(?:v(?:ersion)?\s*)?\d+\.\d+(?:\.\d+)?\b/gi },
  { code: "unsupported_date", label: "날짜", re: /(?:20\d{2}[년./-]\s?\d{1,2}(?:[월./-]\s?\d{1,2}일?)?|20\d{2}년\s*(?:상반기|하반기))/g },
  { code: "unsupported_timing", label: "소요시간", re: /(?:\d+(?:\s?[~-]\s?\d+)?\s*(?:초|분|시간|일)\s*(?:안에?|이내|정도|가량|가까이|걸|소요|대기|만에)|몇\s*(?:초|분|시간)\s*(?:안에?|이내|정도|만에)?)/g },
  { code: "unsupported_quota", label: "할당량", re: /\d[\d,.]*(?:\s?[~-]\s?\d[\d,.]*)?\s*(?:KB|MB|GB|TB|크레딧|명|회)\s*(?:까지|이상|이하|제공|무료|한도|제한|지원|호출|사용자)/gi },
  { code: "unsupported_benchmark", label: "벤치마크", re: /(?:\d+(?:\.\d+)?\s*배\s*(?:빠|느리)|초당\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s*(?:tokens?\/s|tok\/s))/gi },
];

export function auditContentSafety(input: AuditInput): ContentSafetyAudit {
  const bundle = typeof input.evidenceBundle === "string"
    ? parseEvidenceBundle(input.evidenceBundle)
    : input.evidenceBundle ?? null;
  const strict = input.strict ?? bundle?.policyVersion === CONTENT_POLICY_VERSION;
  const evidenceText = (bundle?.entries ?? [])
    .filter((entry) => entry.type === "OFFICIAL_SOURCE" || entry.type === "AUTHOR_EVIDENCE")
    .map((entry) => entry.fact).join("\n").toLowerCase();
  const hasAuthorEvidence = (bundle?.entries ?? []).some((entry) => entry.type === "AUTHOR_EVIDENCE");
  const body = input.bodyMd ?? "";
  const searchable = `${input.title}\n${input.metaDescription ?? ""}\n${body}`;
  const findings: ContentSafetyFinding[] = [];
  const level = (highConfidence: boolean): ContentSafetyLevel =>
    strict && highConfidence ? "block" : "warn";

  const experiences = unique(
    EMPIRICAL_FIRST_PERSON_PATTERNS.flatMap((pattern) => searchable.match(pattern) ?? [])
  );
  if (experiences.length > 0 && !hasAuthorEvidence) {
    findings.push({
      code: "unsupported_experience",
      level: level(true),
      area: "evidence",
      detail: `AUTHOR_EVIDENCE 없는 1인칭 실증 표현 ${experiences.length}개`,
      sample: clip(experiences[0]!),
    });
  }

  // Link destinations identify sources; their date/version path segments are not prose claims.
  // Keep the visible label so an unsupported date written as link text is still checked.
  const prose = withoutCodeFences(searchable)
    .replace(/\]\((?:[^()\\]|\\.)*\)/g, "]")
    .replace(/https?:\/\/[^\s<>]+/g, "");
  for (const pattern of HIGH_RISK_PATTERNS) {
    const claims = unique(prose.match(pattern.re) ?? []);
    const unsupported = claims.filter((claim) => !evidenceSupports(claim, evidenceText));
    if (unsupported.length > 0) {
      findings.push({
        code: pattern.code,
        level: level(true),
        area: "evidence",
        detail: `구조화 근거에 없는 ${pattern.label} 표현 ${unsupported.length}개`,
        sample: unsupported.slice(0, 3).join(", "),
      });
    }
  }

  const absoluteGeneralizations = unique(prose.match(/(?:거의\s*100%|\d{2,3}%\s*(?:이상|확률|대부분)|무조건|항상|반드시\s*성공)/g) ?? []);
  if (absoluteGeneralizations.some((claim) => !evidenceSupports(claim, evidenceText))) {
    findings.push({
      code: "unsupported_frequency",
      level: level(true),
      area: "evidence",
      detail: "구조화 근거에 없는 빈도·성공률 단정",
      sample: absoluteGeneralizations.slice(0, 3).join(", "),
    });
  }
  const softGeneralizations = unique(prose.match(/(?:대부분|가장\s*흔한|흔히|자주\s*발생)/g) ?? []);
  if (softGeneralizations.some((claim) => !evidenceSupports(claim, evidenceText))) {
    findings.push({
      code: "unsupported_generalization",
      level: "warn",
      area: "evidence",
      detail: "근거 범위를 확인해야 하는 일반화 표현",
      sample: softGeneralizations.slice(0, 3).join(", "),
    });
  }

  findings.push(...titlePromiseFindings(input.title, body, evidenceText, strict));
  if (
    /20\d{2}|최신|버전/.test(input.title) &&
    /20\d{2}|최신|버전/.test(body) &&
    !(bundle?.entries ?? []).some((entry) => entry.type === "OFFICIAL_SOURCE" && /20\d{2}|최신|버전|릴리스/.test(entry.fact))
  ) {
    findings.push({
      code: "current_claim_official_evidence_missing",
      level: level(true),
      area: "evidence",
      detail: "제목과 본문의 핵심 날짜·버전 약속을 확인할 공식 근거가 없음",
    });
  }

  const repeated = repeatedParagraphs(body);
  if (repeated.length > 0) {
    findings.push({
      code: "repeated_filler",
      level: level(true),
      area: "body",
      detail: `같은 긴 문단이 3회 이상 반복됨`,
      sample: clip(repeated[0]),
    });
  }

  const fence = fenceIssue(body);
  if (fence) {
    findings.push({
      code: "malformed_fence",
      level: level(true),
      area: "structure",
      detail: fence,
    });
  }

  findings.push(...alignmentFindings(input.title, input.metaDescription ?? "", input.finalLead, body));
  findings.push(...taskFlowFindings(input.title, body, bundle, strict));
  const qualityState = deriveContentQualityState(findings);
  return {
    policyVersion: bundle?.policyVersion ?? CONTENT_POLICY_VERSION,
    strict,
    findings,
    qualityState,
    auditedAt: input.auditedAt ?? new Date().toISOString(),
  };
}

export function classifyRepairStrategy(finding: ContentSafetyFinding): RepairStrategy {
  if (finding.code === "unsupported_experience") return "remove_persona";
  if (finding.code.startsWith("unsupported_title_")) return "retitle";
  if (finding.code.includes("official_evidence") || finding.code.includes("current_source")) return "fetch_official_source";
  if (finding.code.startsWith("task_flow_")) return "complete_task_flow";
  if (["malformed_fence"].includes(finding.code)) return "rewrite_section";
  if (finding.code === "repeated_filler") return "rewrite_section";
  if (finding.code.startsWith("unsupported_")) return "remove_or_soften";
  if (finding.level === "block") return "rewrite_section";
  return "remove_or_soften";
}

export function deriveContentQualityState(
  findings: ContentSafetyFinding[],
  final = false
): ContentQualityState {
  const blocks = findings.filter((finding) => finding.level === "block");
  if (blocks.length === 0) return findings.length > 0 ? "PASSED_WITH_WARNINGS" : "PASSED";
  if (blocks.some((finding) => isResearchFinding(finding.code))) return "RESEARCH_REQUIRED";
  if (final) return blocks.some((finding) => isRejectFinding(finding.code)) ? "REJECTED" : "RESEARCH_REQUIRED";
  return "BLOCK";
}

export function isRejectFinding(code: string): boolean {
  return /^(?:ymyl|expired|semantic_duplicate|off_brand|policy_reject)/.test(code);
}

export function isResearchFinding(code: string): boolean {
  return [
    "comparison_official_evidence_missing",
    "update_current_source_missing",
    "update_current_version_missing",
    "current_claim_official_evidence_missing",
  ].includes(code);
}

function taskFlowFindings(
  title: string,
  body: string,
  bundle: ContentEvidenceBundle | null,
  strict: boolean
): ContentSafetyFinding[] {
  const findings: ContentSafetyFinding[] = [];
  const block = strict ? "block" : "warn";
  const officialFacts = (bundle?.entries ?? []).filter((entry) => entry.type === "OFFICIAL_SOURCE");
  const troubleshooting = /오류|에러|안\s*될|문제|해결/.test(title);
  if (troubleshooting) {
    if (!/(?:원인|진단|증상|왜\s*생)/.test(body)) findings.push(flow("task_flow_diagnosis", block, "문제 진단 또는 원인 설명이 없음"));
    if (!/(?:^|\n)(?:\d+\.|- \[[ xX]\]).*(?:확인|점검|먼저|다음)/m.test(body)) findings.push(flow("task_flow_isolation", block, "원인을 순서대로 격리하는 점검 흐름이 없음"));
    if (!/(?:성공\s*확인|정상\s*(?:동작|출력)|결과\s*확인|해결됐는지\s*확인|확인하는\s*방법|동작\s*확인|--version|재실행해?\s*확인)/.test(body)) findings.push(flow("task_flow_verification", block, "해결 후 성공 확인 절차가 없음"));
    if (!/(?:롤백|되돌|복구|원래\s*(?:값|설정)|변경\s*취소|백업본)/.test(body)) findings.push(flow("task_flow_rollback", block, "변경 실패 시 롤백 절차가 없음"));
  }

  const comparison = /\S+\s+vs\s+\S+|비교|차이|뭘\s*쓸|어떤\s*.*고를/i.test(title);
  if (comparison) {
    const tableAxes = body.split("\n").some((line) => /^\|.*\|.*\|/.test(line));
    if (!tableAxes && !/(?:비용|기능|제한|대상|장점|단점)[\s\S]*(?:비용|기능|제한|대상|장점|단점)/.test(body)) {
      findings.push(flow("comparison_axes_missing", block, "비교 가능한 공통 축이 명시되지 않음"));
    }
    if (/(?:가격|요금|무료|플랜|한도)/.test(`${title}\n${body}`) && !officialFacts.some((entry) => entry.excerpt && /가격|요금|무료|플랜|한도/.test(entry.fact))) {
      findings.push(flow("comparison_official_evidence_missing", block, "상업적 비교의 핵심 가격·플랜 공식 근거가 없음"));
    }
  }

  const update = /업데이트|업그레이드/.test(title);
  if (update) {
    if (!officialFacts.some((entry) => /업데이트|설치|릴리스|버전/.test(entry.fact))) findings.push(flow("update_current_source_missing", block, "업데이트 절차의 현재 공식 출처가 없음"));
    if (/최신|버전/.test(title) && !officialFacts.some((entry) => /\d+\.\d+|최신|릴리스/.test(entry.fact))) findings.push(flow("update_current_version_missing", block, "최신 버전 약속을 확인할 공식 버전 근거가 없음"));
    if (!/(?:백업|복사본|스냅샷)/.test(body)) findings.push(flow("task_flow_backup", block, "업데이트 전 백업 절차가 없음"));
    if (!/(?:macOS|맥|Windows|윈도우|Linux|리눅스)/i.test(body)) findings.push(flow("task_flow_platform", block, "플랫폼별 실행 절차가 없음"));
    if (!/(?:--version|버전\s*확인|정상\s*(?:동작|출력)|업데이트\s*확인)/.test(body)) findings.push(flow("task_flow_verification", block, "업데이트 성공 확인 절차가 없음"));
    if (!/(?:롤백|되돌|다운그레이드|복구|백업본)/.test(body)) findings.push(flow("task_flow_rollback", block, "업데이트 실패 시 롤백 절차가 없음"));
  }
  return dedupeFindings(findings);
}

function flow(code: string, level: ContentSafetyLevel, detail: string): ContentSafetyFinding {
  return { code, level, area: "body", detail };
}

function dedupeFindings(findings: ContentSafetyFinding[]): ContentSafetyFinding[] {
  const seen = new Set<string>();
  return findings.filter((finding) => !seen.has(finding.code) && Boolean(seen.add(finding.code)));
}

function titlePromiseFindings(
  title: string,
  body: string,
  evidenceText: string,
  strict: boolean
): ContentSafetyFinding[] {
  const findings: ContentSafetyFinding[] = [];
  const promisedCount = title.match(/(\d+)\s*가지/);
  if (promisedCount) {
    const expected = Number(promisedCount[1]);
    const numbered = new Set(
      [...body.matchAll(/^(?:#{2,4}\s*)?(?:방법|해결법|원인|단계)?\s*(\d+)[.)번:\s]/gm)]
        .map((match) => Number(match[1]))
        .filter((value) => value > 0 && value <= expected)
    );
    if (numbered.size < expected) {
      findings.push({
        code: "unsupported_title_count",
        level: strict ? "block" : "warn",
        area: "title",
        detail: `제목은 ${expected}가지를 약속하지만 본문에서 확인된 번호 항목은 ${numbered.size}개`,
      });
    }
  }
  const timePromise = title.match(/\d+(?:\s?[~-]\s?\d+)?\s*(?:초|분|시간|일)\s*(?:만에|완성|해결|정리|가이드)?/);
  if (timePromise && !evidenceSupports(timePromise[0], evidenceText)) {
    findings.push({
      code: "unsupported_title_timing",
      level: strict ? "block" : "warn",
      area: "title",
      detail: "제목의 시간 약속이 구조화 근거에 없음",
      sample: timePromise[0],
    });
  }
  const currentPromise = title.match(/20\d{2}년?|최신/);
  if (currentPromise && !evidenceSupports(currentPromise[0], evidenceText)) {
    findings.push({
      code: "unsupported_title_freshness",
      level: "warn",
      area: "title",
      detail: "제목의 최신성 약속을 뒷받침하는 공식 근거를 확인해야 함",
      sample: currentPromise[0],
    });
  }
  if (/무료|가격|요금/.test(title) && !/(무료|가격|요금)/.test(evidenceText)) {
    findings.push({
      code: "unsupported_title_commercial",
      level: "warn",
      area: "title",
      detail: "제목의 가격·무료 약속을 뒷받침하는 공식 근거를 확인해야 함",
    });
  }
  return findings;
}

function alignmentFindings(
  title: string,
  meta: string,
  lead: string,
  body: string
): ContentSafetyFinding[] {
  const tokens = significantTokens(title);
  if (tokens.length === 0) return [];
  const findings: ContentSafetyFinding[] = [];
  const overlap = (text: string) => tokens.filter((token) => text.toLowerCase().includes(token)).length;
  if (meta && overlap(meta) === 0) {
    findings.push({ code: "title_meta_alignment", level: "warn", area: "lead", detail: "제목과 메타의 핵심어가 연결되지 않음" });
  }
  if (overlap(lead) === 0) {
    findings.push({ code: "title_lead_alignment", level: "warn", area: "lead", detail: "제목과 최종 발행 리드의 핵심어가 연결되지 않음" });
  }
  const conclusion = finalContentParagraph(body);
  if (conclusion && overlap(conclusion) === 0) {
    findings.push({ code: "title_conclusion_alignment", level: "warn", area: "body", detail: "제목의 핵심어가 결론에 이어지지 않음" });
  }
  return findings;
}

export function evidenceSupports(claim: string, evidenceText: string): boolean {
  const normalized = normalizeClaim(claim);
  if (!normalized) return false;
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Numeric claims must not match the tail of 120, 1.20, or v12.0.
  const numeric = /\d/.test(normalized);
  const pattern = new RegExp(`${numeric ? "(?<![\\d.])" : ""}${escaped}${/\d$/.test(normalized) ? "(?![\\d.])" : ""}`);
  return evidenceText.split("\n").some((fact) => pattern.test(normalizeClaim(fact)));
}

function normalizeClaim(value: string): string {
  return value
    .toLowerCase()
    .replace(/(?<=\d),(?=\d{3}(?:\D|$))/g, "")
    .replace(/\s/g, "")
    .replace(/약|대략|정도|가량|까지|이상|이하|제공|무료|한도|제한|지원|호출|사용자/g, "");
}

function withoutCodeFences(value: string): string {
  return value.replace(/```[\s\S]*?```/g, "");
}

function repeatedParagraphs(body: string): string[] {
  const counts = new Map<string, { count: number; original: string }>();
  for (const paragraph of withoutCodeFences(body).split(/\n{2,}/)) {
    const normalized = paragraph.replace(/\s+/g, " ").trim();
    if (normalized.length < 80 || /^(?:#|\||-|\d+\.)/.test(normalized)) continue;
    const item = counts.get(normalized) ?? { count: 0, original: normalized };
    item.count++;
    counts.set(normalized, item);
  }
  return [...counts.values()].filter((item) => item.count >= 3).map((item) => item.original);
}

function fenceIssue(body: string): string | null {
  const lines = body.split("\n");
  let open = false;
  for (const line of lines) {
    if (!/^\s*```/.test(line)) continue;
    if (!open && !/^\s*```[a-zA-Z0-9_+#.-]*\s*$/.test(line)) return `잘못된 코드 펜스 시작: ${clip(line)}`;
    open = !open;
  }
  return open ? "닫히지 않은 코드 펜스가 있음" : null;
}

function significantTokens(title: string): string[] {
  const stop = new Set(["사용법", "가이드", "정리", "해결법", "방법", "완전", "실전", "처음", "위한", "때", "가지"]);
  return unique(
    title.toLowerCase().split(/[^0-9a-z가-힣.+]+/).filter((token) => token.length >= 2 && !stop.has(token) && !/^\d+$/.test(token))
  ).slice(0, 6);
}

function finalContentParagraph(body: string): string {
  const beforeRelated = body.split(/^#{2,6}\s*함께 보면 좋은 글/m)[0];
  const paragraphs = withoutCodeFences(beforeRelated)
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter((part) => part && !/^(?:#|\||-|\d+\.)/.test(part));
  return paragraphs.at(-1) ?? "";
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function clip(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 120);
}
