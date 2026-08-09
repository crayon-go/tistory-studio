import { anthropic, DRAFT_MODEL_ID, DRAFT_OUTPUT_CONFIG } from "./anthropic";
import {
  auditContentSafety,
  classifyRepairStrategy,
  deriveContentQualityState,
  isResearchFinding,
  type ContentQualityState,
  type ContentSafetyAudit,
  type ContentSafetyFinding,
  type RepairStrategy,
} from "./content-safety";
import {
  composePublishMarkdown,
  type ContentEvidenceBundle,
  type ContentEvidenceEntry,
} from "./content-policy";
import { pickXmlTag } from "./llm-output";

export const MAX_REPAIR_ATTEMPTS = 2;

export interface RepairContent {
  title: string;
  metaDescription: string;
  bodyMd: string;
}

export interface RepairAttemptResult {
  attempt: number;
  findings: ContentSafetyFinding[];
  strategies: RepairStrategy[];
  evidenceAdditions: ContentEvidenceEntry[];
  beforeExcerpt: string;
  afterExcerpt: string | null;
  compactDiff: string | null;
  result:
    | "applied"
    | "deterministic_applied"
    | "patch_applied"
    | "evidence_fetched"
    | "guard_rejected"
    | "research_required"
    | "unchanged";
  remainingBlocks: ContentSafetyFinding[];
  candidate: RepairContent | null;
  startedAt: string;
  finishedAt: string;
}

export interface ContentRepairResult {
  content: RepairContent;
  evidenceBundle: ContentEvidenceBundle;
  audit: ContentSafetyAudit;
  qualityState: ContentQualityState;
  attempts: RepairAttemptResult[];
  changed: boolean;
}

export interface ContentRepairDependencies {
  rewrite: (input: {
    content: RepairContent;
    findings: ContentSafetyFinding[];
    strategies: RepairStrategy[];
    evidenceBundle: ContentEvidenceBundle;
    signal?: AbortSignal;
  }) => Promise<RepairContent>;
  patchTaskFlow?: (input: {
    content: RepairContent;
    findings: ContentSafetyFinding[];
    evidenceBundle: ContentEvidenceBundle;
    signal?: AbortSignal;
  }) => Promise<TaskFlowPatch[]>;
  fetchEvidence?: (input: {
    content: RepairContent;
    findings: ContentSafetyFinding[];
    evidenceBundle: ContentEvidenceBundle;
    signal?: AbortSignal;
  }) => Promise<{ entries: ContentEvidenceEntry[]; errors: string[] }>;
  now?: () => string;
}

export interface TaskFlowPatch {
  operation: "append_section" | "replace_section";
  heading: string;
  markdown: string;
  targetHeading?: string;
}

export async function runContentRepair(
  input: {
    content: RepairContent;
    evidenceBundle: ContentEvidenceBundle;
    signal?: AbortSignal;
  },
  dependencies: ContentRepairDependencies
): Promise<ContentRepairResult> {
  const now = dependencies.now ?? (() => new Date().toISOString());
  let content = input.content;
  let evidenceBundle = cloneBundle(input.evidenceBundle);
  let audit: ContentSafetyAudit = runAudit(content, evidenceBundle, now());
  const attempts: RepairAttemptResult[] = [];
  let changed = false;

  const researchBlocks = audit.findings.filter(
    (finding) => finding.level === "block" && isResearchFinding(finding.code)
  );
  if (researchBlocks.length > 0) {
    const startedAt = now();
    const fetched = dependencies.fetchEvidence
      ? await dependencies.fetchEvidence({ content, findings: researchBlocks, evidenceBundle, signal: input.signal })
      : { entries: [], errors: ["official source adapter unavailable"] };
    evidenceBundle = mergeEvidence(evidenceBundle, fetched.entries, now());
    audit = auditContentSafetyForRepair(content, evidenceBundle, now());
    const remainingResearch = audit.findings.filter(
      (finding) => finding.level === "block" && isResearchFinding(finding.code)
    );
    attempts.push({
      attempt: 1,
      findings: researchBlocks,
      strategies: ["fetch_official_source", ...(remainingResearch.length ? ["research_required" as const] : [])],
      evidenceAdditions: fetched.entries,
      beforeExcerpt: excerpt(content),
      afterExcerpt: null,
      compactDiff: fetched.entries.length ? `공식 근거 ${fetched.entries.length}개 추가` : null,
      result: remainingResearch.length ? "research_required" : "evidence_fetched",
      remainingBlocks: audit.findings.filter((finding) => finding.level === "block"),
      candidate: null,
      startedAt,
      finishedAt: now(),
    });
    if (remainingResearch.length > 0) {
      return { content, evidenceBundle, audit, qualityState: "RESEARCH_REQUIRED", attempts, changed };
    }
  }

  const deterministicStartedAt = now();
  const deterministic = applyDeterministicTargetedRepairs(content, audit.findings);
  if (deterministic.changed) {
    const deterministicAudit = auditContentSafetyForRepair(deterministic.content, evidenceBundle, now());
    const previousBlocks = new Set(audit.findings.filter((finding) => finding.level === "block").map((finding) => finding.code));
    const newBlocks = deterministicAudit.findings.filter(
      (finding) => finding.level === "block" && !previousBlocks.has(finding.code)
    );
    const accepted = newBlocks.length === 0;
    attempts.push({
      attempt: 1,
      findings: deterministic.findings,
      strategies: accepted ? [...deterministic.strategies, "regenerate_image"] : deterministic.strategies,
      evidenceAdditions: [],
      beforeExcerpt: excerpt(content),
      afterExcerpt: excerpt(deterministic.content),
      compactDiff: compactDiff(content, deterministic.content, [], newBlocks),
      result: accepted ? "deterministic_applied" : "guard_rejected",
      remainingBlocks: accepted
        ? deterministicAudit.findings.filter((finding) => finding.level === "block")
        : audit.findings.filter((finding) => finding.level === "block"),
      candidate: accepted ? deterministic.content : null,
      startedAt: deterministicStartedAt,
      finishedAt: now(),
    });
    if (accepted) {
      content = deterministic.content;
      audit = deterministicAudit;
      changed = true;
    }
  }

  for (let attempt = 1; attempt <= MAX_REPAIR_ATTEMPTS; attempt++) {
    input.signal?.throwIfAborted();
    const blocks = audit.findings.filter((finding) => finding.level === "block");
    if (blocks.length === 0) break;
    const startedAt = now();
    const strategies = uniqueStrategies(blocks.map(classifyRepairStrategy));
    const taskFindings = blocks.filter((finding) => classifyRepairStrategy(finding) === "complete_task_flow");
    const usePatch = taskFindings.length > 0;
    let patchError: string | null = null;
    let candidate: RepairContent;
    if (usePatch) {
      try {
        const patches = await (dependencies.patchTaskFlow ?? patchTaskFlowWithClaude)({
          content,
          findings: taskFindings,
          evidenceBundle,
          signal: input.signal,
        });
        candidate = { ...content, bodyMd: applyTaskFlowPatches(content.bodyMd, patches) };
      } catch (error) {
        patchError = error instanceof Error ? error.message : String(error);
        candidate = content;
      }
    } else {
      candidate = await dependencies.rewrite({
        content,
        findings: blocks,
        strategies,
        evidenceBundle,
        signal: input.signal,
      });
    }
    const violations = repairPreservationViolations(content, candidate, evidenceBundle);
    const candidateAudit = auditContentSafetyForRepair(candidate, evidenceBundle, now());
    const oldCodes = new Set(blocks.map((finding) => finding.code));
    const newBlocks = candidateAudit.findings.filter(
      (finding) => finding.level === "block" && !oldCodes.has(finding.code)
    );
    const unchanged = sameContent(content, candidate);
    const accepted = !patchError && violations.length === 0 && newBlocks.length === 0 && !unchanged;
    attempts.push({
      attempt,
      findings: blocks,
      strategies: accepted ? [...strategies, "regenerate_image"] : strategies,
      evidenceAdditions: [],
      beforeExcerpt: excerpt(content),
      afterExcerpt: excerpt(candidate),
      compactDiff: [patchError, compactDiff(content, candidate, violations, newBlocks)].filter(Boolean).join(" | ").slice(0, 1000),
      result: unchanged ? "unchanged" : accepted ? usePatch ? "patch_applied" : "applied" : "guard_rejected",
      remainingBlocks: accepted
        ? candidateAudit.findings.filter((finding) => finding.level === "block")
        : blocks,
      candidate: accepted ? candidate : null,
      startedAt,
      finishedAt: now(),
    });
    if (accepted) {
      content = candidate;
      audit = candidateAudit;
      changed = true;
    }
  }

  const qualityState = deriveContentQualityState(audit.findings, true);
  if (qualityState === "REJECTED" && attempts.length > 0) {
    const last = attempts[attempts.length - 1]!;
    if (!last.strategies.includes("reject")) last.strategies.push("reject");
  }
  return { content, evidenceBundle, audit: { ...audit, qualityState }, qualityState, attempts, changed };
}

export const defaultContentRepairDependencies: ContentRepairDependencies = {
  rewrite: rewriteWithClaude,
  patchTaskFlow: patchTaskFlowWithClaude,
};

async function rewriteWithClaude(input: Parameters<ContentRepairDependencies["rewrite"]>[0]): Promise<RepairContent> {
  const evidence = input.evidenceBundle.entries
    .map((entry) => `[${entry.type}:${entry.id}] ${entry.fact}`)
    .join("\n") || "(근거 없음)";
  const findings = input.findings
    .map((finding) => `- ${finding.code}: ${finding.detail}${finding.sample ? ` (${finding.sample})` : ""}`)
    .join("\n");
  const stream = anthropic().messages.stream(
    {
      model: DRAFT_MODEL_ID,
      max_tokens: 24_000,
      output_config: DRAFT_OUTPUT_CONFIG,
      system: `당신은 한국어 기술 문서 자동 수리기입니다. 주어진 차단 finding만 최소 범위로 고칩니다.
근거에 없는 사실·경험·수치·빈도·가격·버전·날짜를 절대 만들지 않습니다. 근거가 없으면 해당 주장을 제거하거나 정성적으로 완화하고, 제목 약속을 낮춥니다.
기존의 지원되는 사실, Markdown 링크, 코드 블록, 표, 기존 헤딩은 그대로 보존합니다. 필요한 작업 흐름 헤딩은 추가할 수 있습니다.
반드시 <title><meta><body> 태그만 반환합니다.`,
      messages: [{
        role: "user",
        content: `수리 전략: ${input.strategies.join(", ")}\n\n차단 finding:\n${findings}\n\n허용 근거:\n${evidence}\n\n<title>${input.content.title}</title>\n<meta>${input.content.metaDescription}</meta>\n<body>${input.content.bodyMd}</body>`,
      }],
    },
    input.signal ? { signal: input.signal } : undefined
  );
  const message = await stream.finalMessage();
  if (message.stop_reason === "max_tokens") {
    throw new Error("repair response reached max_tokens limit");
  }
  const block = message.content.find((item) => item.type === "text");
  const text = block?.type === "text" ? block.text : "";
  const title = pickXmlTag(text, "title");
  const bodyMd = pickXmlTag(text, "body");
  if (!title || !bodyMd) throw new Error("repair response missing title/body");
  return { title, metaDescription: pickXmlTag(text, "meta"), bodyMd };
}

async function patchTaskFlowWithClaude(input: {
  content: RepairContent;
  findings: ContentSafetyFinding[];
  evidenceBundle: ContentEvidenceBundle;
  signal?: AbortSignal;
}): Promise<TaskFlowPatch[]> {
  const findings = input.findings.map((finding) => `- ${finding.code}: ${finding.detail}`).join("\n");
  const evidence = input.evidenceBundle.entries.map((entry) => `[${entry.type}:${entry.id}] ${entry.fact}`).join("\n") || "(근거 없음)";
  const stream = anthropic().messages.stream(
    {
      model: DRAFT_MODEL_ID,
      max_tokens: 4_000,
      output_config: DRAFT_OUTPUT_CONFIG,
      system: `당신은 한국어 기술 문서의 누락된 작업 흐름만 보완합니다. 기존 본문을 다시 쓰지 않습니다.
JSON 배열만 <patches> 태그 안에 반환합니다. 각 항목은 {"operation":"append_section"|"replace_section","heading":"제목","targetHeading":"교체할 기존 제목","markdown":"본문"} 형식입니다.
기본은 append_section입니다. replace_section은 finding이 명시적으로 기존 섹션 교체를 요구할 때만 사용합니다. 근거에 없는 수치·경험·사실을 만들지 않습니다. markdown 안에 기존 본문, 코드, 표, 링크를 복사하지 않습니다.`,
      messages: [{
        role: "user",
        content: `누락 finding:\n${findings}\n\n허용 근거:\n${evidence}\n\n기존 본문은 참고만 하고 출력에 복사하지 마세요:\n<body>${input.content.bodyMd}</body>`,
      }],
    },
    input.signal ? { signal: input.signal } : undefined
  );
  const message = await stream.finalMessage();
  if (message.stop_reason === "max_tokens") throw new Error("task-flow patch response reached max_tokens limit");
  const block = message.content.find((item) => item.type === "text");
  const text = block?.type === "text" ? block.text : "";
  const raw = pickXmlTag(text, "patches");
  if (!raw) throw new Error("task-flow patch response missing patches");
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) throw new Error("task-flow patches must be an array");
  return parsed.map(validatePatch);
}

function validatePatch(value: unknown): TaskFlowPatch {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid task-flow patch");
  const patch = value as Partial<TaskFlowPatch>;
  if ((patch.operation !== "append_section" && patch.operation !== "replace_section") || !patch.heading?.trim() || !patch.markdown?.trim()) {
    throw new Error("invalid task-flow patch fields");
  }
  if (patch.operation === "replace_section" && !patch.targetHeading?.trim()) throw new Error("replace patch requires targetHeading");
  if (/^#{1,6}\s/m.test(patch.markdown) || /```/.test(patch.markdown) || /^\|.*\|/m.test(patch.markdown)) {
    throw new Error("patch markdown cannot contain headings, code fences, or tables");
  }
  return {
    operation: patch.operation,
    heading: patch.heading.trim().replace(/^#{1,6}\s+/, ""),
    markdown: patch.markdown.trim(),
    targetHeading: patch.targetHeading?.trim().replace(/^#{1,6}\s+/, ""),
  };
}

export function applyTaskFlowPatches(body: string, patches: TaskFlowPatch[]): string {
  let result = body;
  for (const patch of patches) {
    const valid = validatePatch(patch);
    if (valid.operation === "append_section") {
      result = `${result.trimEnd()}\n\n## ${valid.heading}\n\n${valid.markdown}\n`;
      continue;
    }
    const target = valid.targetHeading!;
    const lines = result.split("\n");
    const start = lines.findIndex((line) => /^#{2,6}\s+/.test(line) && line.replace(/^#{2,6}\s+/, "").trim() === target);
    if (start < 0) throw new Error(`target section not found: ${target}`);
    const level = lines[start].match(/^#+/)![0].length;
    let end = start + 1;
    while (end < lines.length) {
      const heading = lines[end].match(/^(#+)\s+/);
      if (heading && heading[1].length <= level) break;
      end++;
    }
    lines.splice(start + 1, end - start - 1, "", valid.markdown, "");
    result = lines.join("\n");
  }
  return result;
}

export function applyDeterministicTargetedRepairs(
  content: RepairContent,
  findings: ContentSafetyFinding[]
): { content: RepairContent; changed: boolean; findings: ContentSafetyFinding[]; strategies: RepairStrategy[] } {
  const repairableCodes = new Set([
    "unsupported_timing",
    "unsupported_title_timing",
    "unsupported_quota",
    "unsupported_frequency",
    "unsupported_generalization",
    "unsupported_experience",
  ]);
  const targeted = findings.filter((finding) => repairableCodes.has(finding.code));
  if (targeted.length === 0) return { content, changed: false, findings: [], strategies: [] };
  let next = { ...content };
  for (const finding of targeted) {
    next = {
      title: repairTitleText(next.title, finding),
      metaDescription: repairPlainText(next.metaDescription, finding),
      bodyMd: transformOutsideFences(next.bodyMd, (segment) => repairPlainText(segment, finding)),
    };
  }
  return {
    content: next,
    changed: !sameContent(content, next),
    findings: targeted,
    strategies: uniqueStrategies(targeted.map(classifyRepairStrategy)),
  };
}

// 제목 전용 복구.
//
// 제목은 문장이 아니라 명사구다. 본문용 치환구("환경과 절차에 따라" 등)를 제목에
// 그대로 끼워넣으면 문법이 깨진 제목이 발행된다 (실측: "매일 아침 슬랙으로 받는
// 환경과 절차에 따라 세팅법"). 검색결과에서 이런 제목은 클릭을 받지 못하므로,
// 제목에서는 근거 없는 약속 어구를 **제거**하고 남은 명사구를 다듬는다.
function repairTitleText(value: string, finding: ContentSafetyFinding): string {
  if (!value) return value;
  const samples = finding.sample?.split(/,\s+/).map((sample) => sample.trim()).filter(Boolean) ?? [];
  const removable = new Set([
    "unsupported_timing",
    "unsupported_title_timing",
    "unsupported_quota",
    "unsupported_frequency",
  ]);
  if (!removable.has(finding.code)) {
    // 일반화·경험 표현은 본문 규칙과 동일하게 처리해도 제목 문법이 깨지지 않는다.
    return repairPlainText(value, finding);
  }
  let result = value;
  for (const sample of samples) {
    if (!sample) continue;
    // "5분 만에", "3회 이상" 같은 수식어는 뒤따르는 조사·연결어까지 함께 지운다.
    const escaped = sample.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    result = result.replace(new RegExp(`\\s*${escaped}\\s*(?:만에|안에|이내|까지|으로|로)?`, "g"), " ");
  }
  return tidyTitle(result) || value;
}

// 어구 제거 후 남는 이중 공백·매달린 구두점을 정리한다.
// 정리 결과가 너무 짧아지면(제목 구실을 못 하면) 호출부가 원본을 유지한다.
export function tidyTitle(value: string): string {
  const cleaned = value
    .replace(/\s+/g, " ")
    .replace(/\s*([:,])\s*/g, "$1 ")
    .replace(/^[\s:,\-—–]+/, "")
    .replace(/[\s:,\-—–]+$/, "")
    .replace(/([:,])\s*([:,])/g, "$1")
    .trim();
  return cleaned.length >= 12 ? cleaned : "";
}

function repairPlainText(value: string, finding: ContentSafetyFinding): string {
  if (!value) return value;
  const samples = finding.sample?.split(/,\s+/).map((sample) => sample.trim()).filter(Boolean) ?? [];
  if (finding.code === "unsupported_quota") {
    return replaceSamples(value, samples, (sample) => /회\s*이상/.test(sample) ? "반복적으로" : "정해진 한도");
  }
  if (finding.code === "unsupported_timing" || finding.code === "unsupported_title_timing") {
    // 본문에서는 문장 안의 부사구로 자연스럽게 읽힌다
    // ("응답은 5~10초 안에 나옵니다" → "응답은 환경과 절차에 따라 나옵니다").
    // 제목은 명사구라 이 치환이 문법을 깨므로 repairTitleText가 따로 처리한다.
    return replaceSamples(value, samples, () => "환경과 절차에 따라");
  }
  if (finding.code === "unsupported_frequency") {
    return replaceSamples(value, samples, () => "환경에 따라");
  }
  if (finding.code === "unsupported_generalization") {
    return replaceSamples(value, samples, () => "일부 환경에서는");
  }
  if (finding.code === "unsupported_experience") {
    return value
      .split("\n")
      .map((line) => line.replace(/[^.!?\n]*(?:(?:저는|제가|저도|제\s*경험(?:상|으로)?)\s*.{0,80}?(?:써\s*보|사용|설치|실행|측정|확인|테스트|겪|막혔|실패|성공|해결|걸렸|시도|바꿨|만들었|헷갈렸|발견|느꼈|알게)|직접\s*.{0,30}?(?:써\s*봤|사용해?\s*봤|설치해?\s*봤|실행해?\s*봤|측정했|확인했|테스트했|겪었|막혔|실패했|성공했|해결했|걸렸|시도했|바꿨|만들었|발견했|느꼈))[^.!?\n]*[.!?]?\s*/g, ""))
      .join("\n");
  }
  return value;
}

function replaceSamples(value: string, samples: string[], replacement: (sample: string) => string): string {
  let result = value;
  for (const sample of samples) {
    result = result.split(sample).join(replacement(sample));
  }
  return result;
}

function transformOutsideFences(value: string, transform: (segment: string) => string): string {
  const parts = value.split(/(```[^\n]*\n[\s\S]*?```)/g);
  return parts.map((part, index) => index % 2 === 1 ? part : transform(part)).join("");
}

function auditContentSafetyForRepair(content: RepairContent, bundle: ContentEvidenceBundle, at: string) {
  const finalLead = composePublishMarkdown(content.bodyMd, content.metaDescription).markdown
    .split(/\n{2,}/).map((part) => part.trim()).find(Boolean) ?? "";
  return auditContentSafety({
    title: content.title,
    metaDescription: content.metaDescription,
    bodyMd: content.bodyMd,
    finalLead,
    evidenceBundle: bundle,
    strict: true,
    auditedAt: at,
  });
}

function runAudit(content: RepairContent, bundle: ContentEvidenceBundle, at: string) {
  return auditContentSafetyForRepair(content, bundle, at);
}

export function repairPreservationViolations(
  before: RepairContent,
  after: RepairContent,
  evidenceBundle: ContentEvidenceBundle
): string[] {
  const violations: string[] = [];
  preserveAll("링크", markdownLinks(before.bodyMd), after.bodyMd, violations);
  preserveAll("코드 블록", fencedBlocks(before.bodyMd), after.bodyMd, violations);
  preserveAll("표", tableBlocks(before.bodyMd), after.bodyMd, violations);
  preserveHeadingOrder(headings(before.bodyMd), headings(after.bodyMd), violations);
  const evidenceText = evidenceBundle.entries.map((entry) => entry.fact).join("\n");
  for (const claim of highRiskFragments(`${before.title}\n${before.metaDescription}\n${before.bodyMd}`)) {
    if (normalized(evidenceText).includes(normalized(claim)) && !normalized(`${after.title}\n${after.metaDescription}\n${after.bodyMd}`).includes(normalized(claim))) {
      violations.push(`지원되는 사실 변경: ${claim}`);
    }
  }
  return violations;
}

function mergeEvidence(bundle: ContentEvidenceBundle, additions: ContentEvidenceEntry[], at: string): ContentEvidenceBundle {
  const seen = new Set(bundle.entries.map((entry) => `${entry.sourceUrl}|${entry.fact}`));
  return {
    ...bundle,
    collectedAt: at,
    entries: [...bundle.entries, ...additions.filter((entry) => !seen.has(`${entry.sourceUrl}|${entry.fact}`))],
  };
}

function cloneBundle(bundle: ContentEvidenceBundle): ContentEvidenceBundle {
  return JSON.parse(JSON.stringify(bundle)) as ContentEvidenceBundle;
}

function preserveAll(label: string, values: string[], target: string, violations: string[]) {
  for (const value of values) if (!target.includes(value)) violations.push(`${label} 삭제·변경`);
}

function preserveHeadingOrder(before: string[], after: string[], violations: string[]) {
  let index = 0;
  for (const heading of after) if (heading === before[index]) index++;
  if (index !== before.length) violations.push("기존 헤딩 삭제·순서 변경");
}

function markdownLinks(value: string) { return [...value.matchAll(/\[[^\]]+\]\([^)]+\)/g)].map((match) => match[0]); }
function fencedBlocks(value: string) { return [...value.matchAll(/```[^\n]*\n[\s\S]*?```/g)].map((match) => match[0]); }
function tableBlocks(value: string) { return value.split(/\n{2,}/).filter((part) => /^\|.*\|/m.test(part)); }
function headings(value: string) { return value.split("\n").filter((line) => /^#{1,6}\s+/.test(line)); }
function highRiskFragments(value: string) {
  return [...value.matchAll(/(?:[$₩]\s?\d[\d,.]*|\d[\d,.]*\s?(?:원|달러|USD|만원|초|분|시간|일|KB|MB|GB|TB|명|회)|\bv?\d+\.\d+(?:\.\d+)?\b)/gi)].map((match) => match[0]);
}
function normalized(value: string) { return value.toLowerCase().replace(/[,\s]/g, ""); }
function uniqueStrategies(values: RepairStrategy[]): RepairStrategy[] { return [...new Set(values)]; }
function sameContent(a: RepairContent, b: RepairContent) { return a.title === b.title && a.metaDescription === b.metaDescription && a.bodyMd === b.bodyMd; }
function excerpt(content: RepairContent) { return `${content.title}\n${content.metaDescription}\n${content.bodyMd}`.replace(/\s+/g, " ").slice(0, 500); }
function compactDiff(before: RepairContent, after: RepairContent, violations: string[], newBlocks: ContentSafetyFinding[]) {
  const parts = [
    before.title === after.title ? null : `제목: ${before.title} -> ${after.title}`,
    `본문 ${before.bodyMd.length}자 -> ${after.bodyMd.length}자`,
    violations.length ? `보존 위반: ${violations.join(", ")}` : null,
    newBlocks.length ? `새 차단: ${newBlocks.map((finding) => finding.code).join(", ")}` : null,
  ].filter(Boolean);
  return parts.join(" | ").slice(0, 1000);
}
