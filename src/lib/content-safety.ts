import {
  CONTENT_POLICY_VERSION,
  parseEvidenceBundle,
  type ContentEvidenceBundle,
  type ContentEvidenceEntry,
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
  // Optional for persisted audits. A lexical receipt is not semantic verification.
  evidenceReceipts?: ContentEvidenceReceipt[];
}

export interface ContentEvidenceReceipt {
  code: string;
  claim: string;
  context: string;
  evidenceId: string;
  sourceUrl: string | null;
  fact: string;
  match: "scoped_lexical";
}

interface AuditInput {
  title: string;
  metaDescription: string | null;
  bodyMd: string | null;
  finalLead: string;
  evidenceBundle?: string | ContentEvidenceBundle | null;
  collectionErrors?: string[] | string | null;
  strict?: boolean;
  auditedAt?: string;
}

const EMPIRICAL_FIRST_PERSON_PATTERNS = [
  /(?<![\p{L}\p{N}_])(?:저는|제가|저도|제\s*경험(?:상|으로)?)\s*.{0,80}?(?:써\s*보|사용|설치|실행|측정|확인|테스트|겪|막혔|실패|성공|해결|걸렸|시도|바꿨|만들었|헷갈렸|발견|느꼈|알게)/gu,
  /직접\s*.{0,30}?(?:써\s*봤|사용해?\s*봤|설치해?\s*봤|실행해?\s*봤|측정했|확인했|테스트했|겪었|막혔|실패했|성공했|해결했|걸렸|시도했|바꿨|만들었|발견했|느꼈)/g,
];
const HIGH_RISK_PATTERNS: Array<{ code: string; label: string; re: RegExp }> = [
  { code: "unsupported_price", label: "가격", re: /(?:(?:[$₩]|USD|KRW)\s?\d[\d,.]*|\d[\d,.]*\s?(?:만원|원|달러|USD|KRW))(?:\s*(?:대|부터|이상|이하))?/gi },
  { code: "unsupported_version", label: "버전", re: /\b(?:v(?:ersion)?\s*)?\d+\.\d+(?:\.\d+)?\b/gi },
  { code: "unsupported_date", label: "날짜", re: /(?:20\d{2}[년./-]\s?\d{1,2}(?:[월./-]\s?\d{1,2}일?)?|20\d{2}년\s*(?:상반기|하반기))/g },
  { code: "unsupported_timing", label: "소요시간", re: /(?:\d+(?:\s?[~-]\s?\d+)?\s*(?:초|분|시간|일)\s*(?:안에?|이내|정도|가량|가까이|걸|소요|대기|만에)|몇\s*(?:초|분|시간)\s*(?:안에?|이내|정도|만에)?)/g },
  { code: "unsupported_quota", label: "할당량", re: /\d[\d,.]*(?:\s?[~-]\s?\d[\d,.]*)?\s*(?:KB|MB|GB|TB|크레딧|명|회|credits?\b|requests?\b|users?\b|sources?\b|words?\b)(?:\s*(?:까지|이상|이하|제공|무료|한도|제한|지원|호출|사용자))?/gi },
  { code: "unsupported_benchmark", label: "벤치마크", re: /(?:\d+(?:\.\d+)?\s*배\s*(?:빠|느리)|초당\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s*(?:tokens?\/s|tok\/s))/gi },
];

const COMMERCIAL = /가격|요금|무료|플랜|한도|\b(?:pric(?:e|es|ing)|costs?|free|paid|plans?|quotas?|limits?)\b/i;
const UPDATE = /업데이트|업그레이드|설치|릴리스|버전|\b(?:updat(?:e|es|ing)|upgrad(?:e|es|ing)|install(?:ation)?|releases?|versions?)\b/i;
const CURRENT = /20\d{2}|최신|버전|릴리스|\b(?:latest|current|versions?|releases?)\b/i;

export function auditContentSafety(input: AuditInput): ContentSafetyAudit {
  const bundle = typeof input.evidenceBundle === "string"
    ? parseEvidenceBundle(input.evidenceBundle)
    : input.evidenceBundle ?? null;
  const strict = input.strict ?? bundle?.policyVersion === CONTENT_POLICY_VERSION;
  const entries = (bundle?.entries ?? [])
    .filter((entry) => entry.type === "OFFICIAL_SOURCE" || entry.type === "AUTHOR_EVIDENCE");
  const body = input.bodyMd ?? "";
  const searchable = `${input.title}\n${input.metaDescription ?? ""}\n${body}`;
  const findings: ContentSafetyFinding[] = [];
  const evidenceReceipts: ContentEvidenceReceipt[] = [];
  const level = (highConfidence: boolean): ContentSafetyLevel =>
    strict && highConfidence ? "block" : "warn";

  let collectionErrors: unknown = input.collectionErrors;
  if (typeof collectionErrors === "string") {
    try {
      collectionErrors = JSON.parse(collectionErrors);
    } catch {
      // Also accept a single collector message, not just persisted JSON arrays.
    }
  }
  const criticalErrors = unique((Array.isArray(collectionErrors) ? collectionErrors : [collectionErrors])
    .filter((error): error is string => typeof error === "string")
    .map((error) => error.trim())
    // Match the collector's explicit coverage failures, never arbitrary fetch errors.
    .filter((error) => /^https?:\/\/\S+ (?:missing critical selector:|critical selector exceeds excerpt budget \(\d+\):)\s*\S/.test(error)));
  if (criticalErrors.length > 0) {
    findings.push({
      code: "critical_official_evidence_incomplete",
      level: level(true),
      area: "evidence",
      detail: `필수 공식 근거 수집 범위가 불완전함: ${criticalErrors.length}개 누락 또는 발췌 예산 초과`,
      sample: criticalErrors.slice(0, 3).join("\n"),
    });
  }

  // Keep occurrences separate: the same value in another product/period is another claim.
  // Link destinations identify sources; their date/version segments are not prose claims.
  const prose = withoutCodeFences(searchable)
    .replace(/\]\((?:[^()\\]|\\.)*\)/g, "]")
    .replace(/https?:\/\/[^\s<>]+/g, "");
  const contexts = claimContexts(prose, input.title);
  const experiences = contexts.filter((context) => {
    const { text } = context;
    if (!EMPIRICAL_FIRST_PERSON_PATTERNS.some((pattern) => new RegExp(pattern).test(text))) return false;
    const entry = entries.find((entry) => entry.type === "AUTHOR_EVIDENCE" &&
      claimContexts(entry.fact, entry.source).some((fact) =>
        scopeSupports(context, fact) && authorSupports(text, fact.text)));
    if (entry) evidenceReceipts.push(receipt("unsupported_experience", text, text, entry));
    return !entry;
  });
  if (experiences.length > 0) {
    findings.push({
      code: "unsupported_experience",
      level: level(true),
      area: "evidence",
      detail: `관련 AUTHOR_EVIDENCE를 확인하지 못한 1인칭 실증 표현 ${experiences.length}개`,
      sample: clip(experiences[0]!.text),
    });
  }

  for (const pattern of HIGH_RISK_PATTERNS) {
    const unsupported: string[] = [];
    for (const context of contexts) {
      const { text, qualifierContext } = context;
      const claims = text.match(pattern.re) ?? [];
      for (const claim of claims) {
        const entry = entries.find((entry) => claimContexts(entry.fact, entry.source).some((fact) =>
          claims.length === 1 && (fact.text.match(pattern.re) ?? []).length === 1 &&
          scopeSupports(context, fact, true) &&
          sameQualifiers(qualifierContext, fact.qualifierContext, pattern.code !== "unsupported_version") &&
          (fact.text.match(pattern.re) ?? []).some((value) => numericValue(claim) === numericValue(value))));
        if (entry) evidenceReceipts.push(receipt(pattern.code, claim, text, entry));
        else unsupported.push(clip(text));
      }
    }
    if (unsupported.length > 0) {
      findings.push({
        code: pattern.code,
        level: level(true),
        area: "evidence",
        detail: `동일 범위의 구조화 근거를 확인하지 못한 ${pattern.label} 표현 ${unsupported.length}개`,
        sample: unsupported.slice(0, 3).join(", "),
      });
    }
  }

  const absoluteGeneralizations = unique(prose.match(/(?:거의\s*100%|\d{2,3}%\s*(?:이상|확률|대부분)|무조건|항상|반드시\s*성공)/g) ?? []);
  const supportsInContext = (claim: string) => contexts.filter(({ text }) => text.includes(claim)).every((context) =>
    entries.some((entry) => claimContexts(entry.fact, entry.source).some((fact) =>
      scopeSupports(context, fact) && sameQualifiers(context.qualifierContext, fact.qualifierContext) && evidenceSupports(claim, fact.text))));
  if (absoluteGeneralizations.some((claim) => !supportsInContext(claim))) {
    findings.push({
      code: "unsupported_frequency",
      level: level(true),
      area: "evidence",
      detail: "구조화 근거에 없는 빈도·성공률 단정",
      sample: absoluteGeneralizations.slice(0, 3).join(", "),
    });
  }
  const softGeneralizations = unique(prose.match(/(?:대부분|가장\s*흔한|흔히|자주\s*발생)/g) ?? []);
  if (softGeneralizations.some((claim) => !supportsInContext(claim))) {
    findings.push({
      code: "unsupported_generalization",
      level: "warn",
      area: "evidence",
      detail: "근거 범위를 확인해야 하는 일반화 표현",
      sample: softGeneralizations.slice(0, 3).join(", "),
    });
  }

  findings.push(...titlePromiseFindings(input.title, withoutCodeFences(body), entries, strict));
  if (
    CURRENT.test(input.title) &&
    CURRENT.test(withoutCodeFences(body)) &&
    !topicEvidence(input.title, entries, (entry, text) => entry.type === "OFFICIAL_SOURCE" && CURRENT.test(text))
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
    evidenceReceipts,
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
    "critical_official_evidence_incomplete",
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

  const comparison = /\S+\s+vs\s+\S+|비교|차이|뭘\s*쓸|어떤\s*.*고를|\bcompar(?:e|ison)\b/i.test(title);
  if (comparison) {
    const tableAxes = body.split("\n").some((line) => /^\|.*\|.*\|/.test(line));
    if (!tableAxes && !/(?:비용|기능|제한|대상|장점|단점)[\s\S]*(?:비용|기능|제한|대상|장점|단점)/.test(body)) {
      findings.push(flow("comparison_axes_missing", block, "비교 가능한 공통 축이 명시되지 않음"));
    }
    if (COMMERCIAL.test(`${title}\n${withoutCodeFences(body)}`) && !topicEvidence(title, officialFacts, (entry, text) => Boolean(entry.excerpt) && COMMERCIAL.test(text))) {
      findings.push(flow("comparison_official_evidence_missing", block, "상업적 비교의 핵심 가격·플랜 공식 근거가 없음"));
    }
  }

  const update = /업데이트|업그레이드|\b(?:update|upgrade)\b/i.test(title);
  if (update) {
    if (!topicEvidence(title, officialFacts, (_entry, text) => UPDATE.test(text))) findings.push(flow("update_current_source_missing", block, "업데이트 절차의 현재 공식 출처가 없음"));
    if (/최신|버전|\b(?:latest|version)\b/i.test(title) && !topicEvidence(title, officialFacts, (_entry, text) => /\d+\.\d+|최신|릴리스|\b(?:latest|release)\b/i.test(text))) findings.push(flow("update_current_version_missing", block, "최신 버전 약속을 확인할 공식 버전 근거가 없음"));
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
  entries: ContentEvidenceEntry[],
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
  if (timePromise && !entries.some((entry) => claimContexts(entry.fact, entry.source).some((fact) =>
    scopeSupports({ text: title, topic: title }, fact) && sameQualifiers(title, fact.qualifierContext) && evidenceSupports(timePromise[0], fact.text)))) {
    findings.push({
      code: "unsupported_title_timing",
      level: strict ? "block" : "warn",
      area: "title",
      detail: "제목의 시간 약속이 구조화 근거에 없음",
      sample: timePromise[0],
    });
  }
  const currentPromise = title.match(/20\d{2}년?|최신/);
  if (currentPromise && !topicEvidence(title, entries, (entry, text) => entry.type === "OFFICIAL_SOURCE" &&
    (currentPromise[0] === "최신" ? /최신|\blatest\b/i.test(text) : evidenceSupports(currentPromise[0], text)))) {
    findings.push({
      code: "unsupported_title_freshness",
      level: "warn",
      area: "title",
      detail: "제목의 최신성 약속을 뒷받침하는 공식 근거를 확인해야 함",
      sample: currentPromise[0],
    });
  }
  if (COMMERCIAL.test(title) && !topicEvidence(title, entries, (entry, text) => entry.type === "OFFICIAL_SOURCE" && COMMERCIAL.test(text))) {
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
  // Compatibility helper for fragment-preservation callers, not a scoped fact verifier.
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
    .replace(/\s/g, "");
}

function withoutCodeFences(value: string): string {
  return scanFences(value).prose;
}

function receipt(code: string, claim: string, context: string, entry: ContentEvidenceEntry): ContentEvidenceReceipt {
  return { code, claim, context, evidenceId: entry.id, sourceUrl: entry.sourceUrl, fact: entry.fact, match: "scoped_lexical" };
}

interface ClaimScope {
  text: string;
  topic: string;
  headingScopes?: string[][];
}

function claimContexts(value: string, topic: string): Array<ClaimScope & { qualifierContext: string }> {
  const result: Array<ClaimScope & { qualifierContext: string }> = [];
  const headings: Array<{ depth: number; text: string }> = [];
  for (const line of value.split(/\r?\n/)) {
    const heading = line.match(/^(#{1,6})\s+(.+)/);
    if (heading) {
      while (headings.length && headings.at(-1)!.depth >= heading[1].length) headings.pop();
      headings.push({ depth: heading[1].length, text: heading[2] });
    }
    const inherited = [...headings].reverse().find((item) => topicTokens(item.text, true).length)?.text ?? topic;
    const headingScopes: string[][] = [];
    for (const [index, heading] of headings.entries()) {
      let tokens = topicTokens(heading.text, true);
      if (!tokens.length) continue;
      // Narrow comparison ancestors to the selected child, without dropping product
      // tokens from ordinary headings such as "Beta Pro" above a nested "Pro".
      if (/\b(?:vs\.?|versus|compar(?:e|ison))\b|비교|차이/i.test(heading.text)) {
        const child = headings.slice(index + 1).map((item) => topicTokens(item.text, true))
          .find((childTokens) => childTokens.some((token) => tokens.includes(token)));
        if (child) tokens = tokens.filter((token) => child.includes(token));
      }
      headingScopes.push(tokens);
    }
    // Do not join independent sentences or rows. Keep nonnumeric qualifier clauses
    // attached: "$20, billed annually" must not become an unqualified "$20".
    for (const sentence of line.split(/[!?]|\.(?=\s|$)/)) {
      const clauses: string[] = [];
      for (const part of sentence.split(/,(?!\d)|;|(?:이고|이며)\s+|\s+(?:and|but|그리고|반면)\s+/i)) {
        const previous = clauses.at(-1);
        if (previous && (!/\d/.test(previous) || !/\d/.test(part))) clauses[clauses.length - 1] += `, ${part}`;
        else if (part.trim()) clauses.push(part.trim());
      }
      for (const text of clauses) result.push({ text, topic: inherited, headingScopes,
        qualifierContext: [...headings.map((item) => item.text), text].join("\n") });
    }
  }
  return result;
}

// An intentionally small lexical vocabulary, not entity recognition or translation.
const SCOPE_STOP = new Set((
  "a an the is are was were be been has have had it its this that these those of for to in on at with from by or and but as " +
  "each per up can only not no do does you your use uses using used offers includes include available provided provides " +
  "price prices pricing cost costs plan plans quota quotas limit limits limited unlimited free paid monthly month months annual annually year yearly years " +
  "daily day days weekly week weeks billing billed minimum maximum min max least most about exactly latest current version versions release releases " +
  "update updates upgrade install installation download storage request requests user users project file notebook sources source words credits " +
  "kb mb gb tb usd krw v vs comparison compare official reference cli author test " +
  "도구 제품 사양 안내 요금 가격 비용 플랜 비교 차이 무료 유료 한도 제한 저장 공간 버전 최신 릴리스 업데이트 업그레이드 설치 방법 확인 순서 " +
  "가이드 정리 설정 화면 제공 지원 사용 월 연 연간 월간 일 주 최소 최대 이상 이하 까지 직접 제가 저는 저도 경험 공식 문서"
).split(/\s+/));

function topicTokens(text: string, title = false): string[] {
  const words = text.toLowerCase().match(/[a-z][a-z0-9]*(?:[.+-][a-z0-9]+)*/g) ?? [];
  const korean = title ? text.match(/[가-힣]{2,}/g) ?? []
    : [...text.matchAll(/([가-힣]{2,})(?:은|는|의)(?=\s|$)|(?:^|[|\s])([가-힣]{2,})(?=\s+(?:가격|요금|플랜|월|연|한도|최대|최소|무료|유료|버전|\d))/g)]
      .map((match) => match[1] ?? match[2]);
  return unique([...words, ...korean.map((word) => word.replace(/(?:에서는|에서|으로|과|와|은|는|을|를|의)$/, ""))]
    .filter((word) => !SCOPE_STOP.has(word) && !/^v?\d/.test(word)));
}

function scopeSupports(claim: ClaimScope, fact: ClaimScope, exactTopics = false): boolean {
  // Explicit product headings remain constraints even when the clause names a plan.
  const local = unique([...topicTokens(claim.text), ...(claim.headingScopes ?? []).flat()]);
  const required = local.length ? local : topicTokens(claim.topic, true);
  const factTokens = unique([...topicTokens(fact.text), ...(fact.headingScopes ?? []).flat()]);
  const available = factTokens.length ? factTokens : topicTokens(fact.topic, true);
  if (!required.length) return !available.length;
  if (exactTopics && available.some((token) => !required.includes(token))) return false;
  // Source labels can identify an otherwise unnamed product, but never override a named one.
  return required.every((token) => available.includes(token) ||
    new RegExp(`(?<![\\p{L}\\p{N}])${token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[^\\p{L}\\p{N}]|은|는|의|을|를|에서)`, "iu").test(fact.text));
}

function topicEvidence(title: string, entries: ContentEvidenceEntry[], relevant: (entry: ContentEvidenceEntry, text: string) => boolean): boolean {
  const topics = topicTokens(title, true);
  // Source-presence gates may cover comparison subjects across separate receipts.
  // This does not establish the accuracy of the comparison itself.
  return (topics.length ? topics : [title]).every((topic) => entries.some((entry) =>
    claimContexts(entry.fact, entry.source).some((fact) => relevant(entry, fact.text) &&
      scopeSupports({ text: topic, topic }, fact))));
}

const QUALIFIERS = [
  /(?:매월|월간|월\s*(?=(?:[$₩]|USD|KRW)?\s*\d)|\/월|\bmonthly\b|\bper month\b|\/mo(?:nth)?\b)/i,
  /(?:매년|연간|연\s*(?=(?:[$₩]|USD|KRW)?\s*\d)|\/(?:연|년)|\bannual(?:ly)?\b|\byearly\b|\bper year\b|\/yr\b|\/year\b)/i,
  /(?:매일|일일|일\s*한도|\bdaily\b|\bper day\b|\/day\b)/i,
  /(?:매주|주간|\bweekly\b|\bper week\b|\/week\b)/i,
  /최소|이상|부터|\b(?:minimum|min|at least|starting at)\b/i,
  /최대|이하|까지|한도|(?<!무)제한|\b(?:maximum|max|up to|at most|limits?|limited)\b/i,
  /무료|\bfree\b/i,
  /유료|\bpaid\b/i,
  /무제한|\bunlimited\b/i,
  /대략|약\s*\d|정도|가량|\b(?:about|approximately)\b/i,
  /사용자\s*당|인당|명당|\bper user\b|\/user\b/i,
  /팀\s*당|\bper team\b|\/team\b/i,
  /프로젝트\s*당|\bper project\b|\/project\b/i,
  /파일\s*당|\bper file\b|\/file\b/i,
  /노트북\s*당|\bper notebook\b|\/notebook\b/i,
  /요청\s*당|호출\s*당|\bper request\b|\/request\b/i,
  /계정\s*당|\bper account\b|\/account\b/i,
  /조직\s*당|\bper organization\b|\/organization\b/i,
  /워크스페이스\s*당|작업\s*공간\s*당|\bper workspace\b|\/workspace\b/i,
  /아니|않|없|불가|미지원|\b(?:not|never|no|without|except)\b/i,
];

function sameQualifiers(claim: string, fact: string, requireFactPeriod = true): boolean {
  const periods = (text: string) => unique((text.match(/20\d{2}(?:년\s*(?:\d{1,2}월(?:\s*\d{1,2}일)?|상반기|하반기)|[./-]\d{1,2}(?:[./-]\d{1,2})?)?/g) ?? [])
    .map(normalizeClaim)).sort();
  const claimedPeriods = periods(claim);
  return QUALIFIERS.every((pattern) => pattern.test(claim) === pattern.test(fact)) &&
    ((!requireFactPeriod && !claimedPeriods.length) || JSON.stringify(claimedPeriods) === JSON.stringify(periods(fact)));
}

function numericValue(value: string): string {
  // Only the value/unit key drops suffixes; scope and qualifiers are compared separately.
  return normalizeClaim(value)
    .replace(/[,.]$/, "")
    .replace(/(?:까지|이상|이하|부터|제공|무료|한도|제한|지원|호출|사용자|정도|가량|가까이|소요|대기|만에|이내|안에?|걸|대)$/g, "")
    .replace(/^(?:\$|usd)([\d,.]+)/, "$1usd")
    .replace(/달러/g, "usd")
    .replace(/^(?:₩|krw)([\d,.]+)/, "$1krw")
    .replace(/(?<!만)원/g, "krw")
    .replace(/^v(?:ersion)?/, "");
}

function authorSupports(claim: string, fact: string): boolean {
  const actions = [/설치|install/i, /측정|measure|benchmark/i, /테스트|test/i, /실행|run|ran/i,
    /실패|막혔|fail/i, /성공|success/i, /해결|resolv/i, /사용|써\s*봤|써\s*보|used?/i,
    /확인|check|confirm/i];
  const claimed = actions.filter((action) => action.test(claim));
  if (!claimed.length || !claimed.every((action) => action.test(fact)) || !sameQualifiers(claim, fact)) return false;
  // Require shared observation text as well as actions; merely mentioning installation is insufficient.
  const observation = (text: string) => text.replace(/제가|저는|저도|직접|했습니다|했어요|했음|했을|해\s*보니|확인함|[.,]/g, " ")
    .split(/\s+/).filter((word) => word.length >= 2 && !topicTokens(word).length &&
      !/^(?:설치|확인|사용|측정|테스트)$/.test(word));
  return observation(claim).some((word) => observation(fact).includes(word));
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
  return scanFences(body).issue;
}

function scanFences(body: string): { prose: string; issue: string | null } {
  let open: string | null = null;
  const prose: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (open) {
      if (fence && fence[1][0] === open[0] && fence[1].length >= open.length && !fence[2].trim()) open = null;
      prose.push("");
    } else if (fence && (fence[1][0] === "~" || !fence[2].includes("`"))) {
      open = fence[1];
      prose.push("");
    } else {
      prose.push(line);
    }
  }
  return { prose: prose.join("\n"), issue: open ? "닫히지 않은 코드 펜스가 있음" : null };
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
