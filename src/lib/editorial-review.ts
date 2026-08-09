import { anthropic, DRAFT_MODEL_ID, DRAFT_OUTPUT_CONFIG } from "./anthropic";
import { applyTaskFlowPatches, repairPreservationViolations, type RepairContent, type TaskFlowPatch } from "./content-repair";
import { auditContentSafety, type ContentSafetyAudit } from "./content-safety";
import { composePublishMarkdown, type ContentEvidenceBundle } from "./content-policy";
import {
  EDITORIAL_FINDING_CODES,
  EDITORIAL_RUBRIC_VERSION,
  editorialContentHash,
  failClosedEditorialEvaluation,
  normalizeEditorialEvaluation,
  parseEditorialEvaluation,
  type EditorialEvaluation,
  type EditorialIndependenceMode,
} from "./editorial-policy";
import { pickXmlTag } from "./llm-output";

export interface EditorialContext {
  intendedReader: string;
  searchIntent: string;
  evidenceBundle: ContentEvidenceBundle;
  deterministicAudit: ContentSafetyAudit;
}

export interface EditorialPatch {
  operation:
    | "replace_title"
    | "replace_meta"
    | "replace_text"
    | "delete_text"
    | "append_section"
    | "replace_section"
    | "delete_section"
    | "move_section_before";
  target?: string;
  replacement?: string;
  heading?: string;
  targetHeading?: string;
  beforeHeading?: string;
  markdown?: string;
}

export interface EditorialRepairReceipt {
  patches: EditorialPatch[];
  outcome: "applied" | "guard_rejected" | "malformed" | "unchanged";
  reasons: string[];
  deterministicAudit: ContentSafetyAudit;
  beforeHash: string;
  afterHash: string | null;
  startedAt: string;
  finishedAt: string;
}

export interface EditorialReviewResult {
  modelId: string;
  independenceMode: EditorialIndependenceMode;
  initial: EditorialEvaluation;
  final: EditorialEvaluation;
  initialContent: RepairContent;
  content: RepairContent;
  repair: EditorialRepairReceipt | null;
  changed: boolean;
}

export interface EditorialReviewDependencies {
  evaluate: (input: {
    content: RepairContent;
    context: EditorialContext;
    modelId: string;
    independenceMode: EditorialIndependenceMode;
    sequence: 1 | 2;
    signal?: AbortSignal;
  }) => Promise<string>;
  repair: (input: {
    content: RepairContent;
    context: EditorialContext;
    evaluation: EditorialEvaluation;
    signal?: AbortSignal;
  }) => Promise<string>;
  now?: () => string;
  model?: () => { modelId: string; independenceMode: EditorialIndependenceMode };
}

export function editorialModelSelection(): { modelId: string; independenceMode: EditorialIndependenceMode } {
  const configured = process.env.EDITORIAL_REVIEW_MODEL_ID?.trim();
  if (configured && configured !== DRAFT_MODEL_ID) {
    return { modelId: configured, independenceMode: "independent_model" };
  }
  return { modelId: configured || DRAFT_MODEL_ID, independenceMode: "same_model_fresh_context" };
}

export async function runEditorialReview(
  input: { content: RepairContent; context: EditorialContext; signal?: AbortSignal },
  dependencies: EditorialReviewDependencies = defaultEditorialReviewDependencies
): Promise<EditorialReviewResult> {
  const now = dependencies.now ?? (() => new Date().toISOString());
  const selection = (dependencies.model ?? editorialModelSelection)();
  const baselineAudit = deterministicAudit(input.content, input.context.evidenceBundle);
  const reviewContext = { ...input.context, deterministicAudit: baselineAudit };
  let initial = await safeEvaluate(input.content, reviewContext, 1, selection, input.signal, dependencies);
  initial = enforceDeterministicBlocks(initial, baselineAudit);
  if (initial.verdict !== "REPAIRABLE") {
    return {
      ...selection,
      initial,
      final: initial,
      initialContent: input.content,
      content: input.content,
      repair: null,
      changed: false,
    };
  }

  const startedAt = now();
  let patches: EditorialPatch[] = [];
  let candidate = input.content;
  let outcome: EditorialRepairReceipt["outcome"] = "malformed";
  let reasons: string[] = [];
  let receiptAudit = input.context.deterministicAudit;
  try {
    patches = parseEditorialPatches(await dependencies.repair({
      content: input.content,
      context: reviewContext,
      evaluation: initial,
      signal: input.signal,
    }));
    receiptAudit = baselineAudit;
    const previousBlocks = new Set(
      baselineAudit.findings.filter((finding) => finding.level === "block").map((finding) => finding.code)
    );
    const accepted: EditorialPatch[] = [];
    candidate = input.content;
    for (const [index, patch] of patches.entries()) {
      try {
        const trial = applyEditorialPatches(candidate, [patch]);
        const allowsHeadingChange = patch.operation === "delete_section" || patch.operation === "move_section_before";
        const preservation = repairPreservationViolations(candidate, trial, input.context.evidenceBundle)
          .filter((violation) => !(allowsHeadingChange && violation === "기존 헤딩 삭제·순서 변경"));
        const trialAudit = deterministicAudit(trial, input.context.evidenceBundle);
        const introducedBlocks = trialAudit.findings
          .filter((finding) => finding.level === "block" && !previousBlocks.has(finding.code))
          .map((finding) => `새 deterministic block: ${finding.code}`);
        const patchReasons = [...preservation, ...introducedBlocks];
        if (patchReasons.length > 0) {
          reasons.push(`patch ${index + 1} 거부: ${patchReasons.join(", ")}`);
          continue;
        }
        candidate = trial;
        receiptAudit = trialAudit;
        accepted.push(patch);
      } catch (error) {
        reasons.push(`patch ${index + 1} 거부: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (accepted.length === 0 || sameContent(input.content, candidate)) {
      outcome = reasons.length > 0 ? "guard_rejected" : "unchanged";
      if (reasons.length === 0) reasons.push("repair patches did not change editorial content");
      candidate = input.content;
    } else {
      outcome = "applied";
      patches = accepted;
    }
  } catch (error) {
    reasons = [error instanceof Error ? error.message : String(error)];
    candidate = input.content;
  }

  const candidateAudit = deterministicAudit(candidate, input.context.evidenceBundle);
  const repairedContext = { ...input.context, deterministicAudit: candidateAudit };
  let final = await safeEvaluate(candidate, repairedContext, 2, selection, input.signal, dependencies);
  if (final.verdict === "REPAIRABLE") {
    final = {
      ...final,
      verdict: "RESEARCH_REQUIRED",
      findings: [...final.findings, {
        code: "verification_incomplete",
        severity: "block",
        detail: "한 번의 편집 수리 후에도 해결 가능한 문제가 남아 추가 자동 수리를 중단함",
      }],
    };
  }
  if (outcome !== "applied" && final.verdict === "PASS") {
    final = failClosedEditorialEvaluation(`editorial repair ${outcome}: ${reasons.join("; ")}`);
  }
  const remainingDeterministicBlocks = candidateAudit.findings.filter((finding) => finding.level === "block");
  if (remainingDeterministicBlocks.length > 0 && final.verdict === "PASS") {
    final = {
      ...final,
      verdict: "RESEARCH_REQUIRED",
      findings: [...final.findings, {
        code: "verification_incomplete",
        severity: "block",
        detail: `결정적 품질 block이 남아 있음: ${remainingDeterministicBlocks.map((finding) => finding.code).join(", ")}`,
      }],
    };
  }
  return {
    ...selection,
    initial,
    final,
    initialContent: input.content,
    content: candidate,
    changed: outcome === "applied",
    repair: {
      patches,
      outcome,
      reasons,
      deterministicAudit: receiptAudit,
      beforeHash: editorialContentHash(input.content),
      afterHash: outcome === "applied" ? editorialContentHash(candidate) : null,
      startedAt,
      finishedAt: now(),
    },
  };
}

function enforceDeterministicBlocks(
  evaluation: EditorialEvaluation,
  audit: ContentSafetyAudit
): EditorialEvaluation {
  const blocks = audit.findings.filter((finding) => finding.level === "block");
  if (blocks.length === 0 || evaluation.verdict !== "PASS") return evaluation;
  return {
    ...evaluation,
    verdict: "RESEARCH_REQUIRED",
    findings: [...evaluation.findings, {
      code: "verification_incomplete",
      severity: "block",
      detail: `결정적 품질 block이 남아 있음: ${blocks.map((finding) => finding.code).join(", ")}`,
    }],
  };
}

async function safeEvaluate(
  content: RepairContent,
  context: EditorialContext,
  sequence: 1 | 2,
  selection: { modelId: string; independenceMode: EditorialIndependenceMode },
  signal: AbortSignal | undefined,
  dependencies: EditorialReviewDependencies
): Promise<EditorialEvaluation> {
  try {
    const raw = await dependencies.evaluate({ content, context, sequence, signal, ...selection });
    return normalizeEditorialEvaluation(parseEditorialEvaluation(raw));
  } catch (error) {
    return failClosedEditorialEvaluation(error);
  }
}

function deterministicAudit(content: RepairContent, evidenceBundle: ContentEvidenceBundle): ContentSafetyAudit {
  const finalLead = composePublishMarkdown(content.bodyMd, content.metaDescription).markdown
    .split(/\n{2,}/).map((part) => part.trim()).find(Boolean) ?? "";
  return auditContentSafety({
    title: content.title,
    metaDescription: content.metaDescription,
    bodyMd: content.bodyMd,
    finalLead,
    evidenceBundle,
    strict: true,
  });
}

export function parseEditorialPatches(text: string): EditorialPatch[] {
  const raw = pickXmlTag(text, "patches");
  if (!raw) throw new Error("editorial repair response missing <patches>");
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 12) throw new Error("editorial patches must contain 1-12 operations");
  return parsed.map(validatePatch);
}

function validatePatch(value: unknown): EditorialPatch {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid editorial patch");
  const raw = value as Record<string, unknown>;
  const patch = {
    ...raw,
    target: stringValue(raw.target ?? raw.original ?? raw.oldText),
    replacement: stringValue(raw.replacement ?? raw.newText ?? raw.text),
    heading: stringValue(raw.heading ?? raw.newHeading),
    targetHeading: stringValue(raw.targetHeading ?? raw.sourceHeading ?? raw.section),
    beforeHeading: stringValue(raw.beforeHeading ?? raw.before ?? raw.destinationHeading),
    markdown: stringValue(raw.markdown ?? raw.content ?? raw.body),
  } as EditorialPatch & { operation: string };
  const explicitOperation = raw.operation ?? raw.op ?? raw.action ?? raw.type;
  patch.operation = normalizePatchOperation(
    typeof explicitOperation === "string" ? explicitOperation : inferPatchOperation(patch)
  );
  const operations = [
    "replace_title", "replace_meta", "replace_text", "delete_text",
    "append_section", "replace_section", "delete_section", "move_section_before",
  ];
  if (!operations.includes(patch.operation)) throw new Error(`invalid editorial patch operation: ${String(patch.operation)}`);
  if ((patch.operation === "replace_title" || patch.operation === "replace_meta") && !patch.replacement?.trim()) {
    throw new Error(`${patch.operation} requires replacement`);
  }
  if (patch.operation === "replace_text") {
    if (!patch.target?.trim() || !patch.replacement?.trim() || patch.target === patch.replacement) throw new Error("replace_text requires distinct target and replacement");
    if (patch.target.includes("\n") || patch.replacement.includes("\n") || /```|^#{1,6}\s|^\|/m.test(`${patch.target}\n${patch.replacement}`)) {
      throw new Error("replace_text cannot modify structural blocks");
    }
  }
  if (patch.operation === "delete_text" && (!patch.target?.trim() || patch.target.includes("\n") || /```|^#{1,6}\s|^\|/m.test(patch.target))) {
    throw new Error("delete_text requires one non-structural target");
  }
  if ((patch.operation === "append_section" || patch.operation === "replace_section") && (!patch.heading?.trim() || !patch.markdown?.trim())) {
    throw new Error(`${patch.operation} requires heading and markdown`);
  }
  if (patch.operation === "replace_section" && !patch.targetHeading?.trim()) throw new Error("replace_section requires targetHeading");
  if (patch.operation === "delete_section" && !(patch.targetHeading?.trim() || patch.heading?.trim())) {
    throw new Error("delete_section requires targetHeading");
  }
  if (patch.operation === "move_section_before" && (!patch.targetHeading?.trim() || !patch.beforeHeading?.trim())) {
    throw new Error("move_section_before requires targetHeading and beforeHeading");
  }
  return patch;
}

function inferPatchOperation(patch: EditorialPatch): string {
  if (patch.targetHeading && patch.beforeHeading) return "move_section_before";
  if (patch.targetHeading && patch.markdown) return "replace_section";
  if ((patch.targetHeading || patch.heading) && !patch.markdown) return "delete_section";
  if (patch.heading && patch.markdown) return "append_section";
  if (patch.target && patch.replacement) return "replace_text";
  if (patch.target && !patch.replacement) return "delete_text";
  return "";
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function applyEditorialPatches(content: RepairContent, patches: EditorialPatch[]): RepairContent {
  const next = { ...content };
  for (const patchValue of patches) {
    const patch = validatePatch(patchValue);
    if (patch.operation === "replace_title") next.title = patch.replacement!.trim();
    else if (patch.operation === "replace_meta") next.metaDescription = patch.replacement!.trim();
    else if (patch.operation === "replace_text") {
      const occurrences = next.bodyMd.split(patch.target!).length - 1;
      if (occurrences !== 1) throw new Error(`replace_text target must occur exactly once, found ${occurrences}`);
      next.bodyMd = next.bodyMd.replace(patch.target!, patch.replacement!);
    } else if (patch.operation === "delete_text") {
      const occurrences = next.bodyMd.split(patch.target!).length - 1;
      if (occurrences !== 1) throw new Error(`delete_text target must occur exactly once, found ${occurrences}`);
      next.bodyMd = next.bodyMd.replace(patch.target!, "").replace(/\n{3,}/g, "\n\n");
    } else if (patch.operation === "delete_section") {
      next.bodyMd = deleteMarkdownSection(next.bodyMd, patch.targetHeading ?? patch.heading!);
    } else if (patch.operation === "move_section_before") {
      next.bodyMd = moveMarkdownSectionBefore(next.bodyMd, patch.targetHeading!, patch.beforeHeading!);
    } else {
      const taskPatch: TaskFlowPatch = {
        operation: patch.operation,
        heading: patch.heading!,
        markdown: patch.markdown!,
        targetHeading: patch.targetHeading,
      };
      next.bodyMd = applyTaskFlowPatches(next.bodyMd, [taskPatch]);
    }
  }
  return next;
}

function normalizePatchOperation(operation: string): EditorialPatch["operation"] {
  const aliases: Record<string, EditorialPatch["operation"]> = {
    remove_text: "delete_text",
    delete_paragraph: "delete_text",
    remove_section: "delete_section",
    move_section: "move_section_before",
    reorder_section: "move_section_before",
  };
  return aliases[operation] ?? operation as EditorialPatch["operation"];
}

function deleteMarkdownSection(body: string, heading: string): string {
  const range = markdownSectionRange(body, heading);
  return `${body.slice(0, range.start)}${body.slice(range.end)}`.replace(/\n{3,}/g, "\n\n").trim();
}

function moveMarkdownSectionBefore(body: string, heading: string, beforeHeading: string): string {
  const source = markdownSectionRange(body, heading);
  const section = body.slice(source.start, source.end).trim();
  const without = `${body.slice(0, source.start)}${body.slice(source.end)}`.replace(/\n{3,}/g, "\n\n");
  const target = markdownSectionRange(without, beforeHeading);
  return `${without.slice(0, target.start)}${section}\n\n${without.slice(target.start)}`.trim();
}

function markdownSectionRange(body: string, heading: string): { start: number; end: number } {
  const name = heading.replace(/^#{1,6}\s+/, "").trim();
  const matches = [...body.matchAll(/^(#{2,6})\s+(.+)$/gm)];
  const index = matches.findIndex((match) => match[2].trim() === name);
  if (index < 0) throw new Error(`section not found: ${heading}`);
  const current = matches[index];
  const level = current[1].length;
  const next = matches.slice(index + 1).find((match) => match[1].length <= level);
  return { start: current.index!, end: next?.index ?? body.length };
}

const REVIEW_SYSTEM_PROMPT = `당신은 생성 과정과 분리된 한국어 기술 콘텐츠 편집 평가자입니다. 작성 프롬프트나 작성 대화는 보지 않았으며, 자신이 글을 작성했다고 주장하지 않습니다.
루브릭 버전: ${EDITORIAL_RUBRIC_VERSION}
각 항목을 1~5점으로 평가합니다: taskCompletion, factualDiscipline, titleAlignment, nonDeveloperFit, naturalness, structure.
finding code는 다음만 사용합니다: ${EDITORIAL_FINDING_CODES.join(", ")}.
PASS는 독자가 안전하게 실행할 수 있고 근거·제목·대상 독자·문체·구조 문제가 없을 때만 사용합니다. 자동 patch로 한 번에 고칠 수 있으면 REPAIRABLE, 외부 조사나 확인이 필요하면 RESEARCH_REQUIRED, 위험하거나 목적에 맞지 않으면 REJECTED입니다.
반드시 <evaluation> 안에 JSON만 반환합니다. 형식: {"scores":{"taskCompletion":1,"factualDiscipline":1,"titleAlignment":1,"nonDeveloperFit":1,"naturalness":1,"structure":1},"findings":[{"code":"verification_incomplete","severity":"block","detail":"...","location":"..."}],"verdict":"PASS|REPAIRABLE|RESEARCH_REQUIRED|REJECTED","confidence":0.0}`;

async function evaluateWithClaude(input: Parameters<EditorialReviewDependencies["evaluate"]>[0]): Promise<string> {
  const evidence = input.context.evidenceBundle.entries.map((entry) => `[${entry.type}:${entry.id}] ${entry.fact} (${entry.sourceUrl ?? entry.source})`).join("\n") || "(구조화 근거 없음)";
  const deterministic = JSON.stringify(input.context.deterministicAudit);
  const response = await anthropic().messages.create({
    model: input.modelId,
    max_tokens: 3_000,
    output_config: DRAFT_OUTPUT_CONFIG,
    system: REVIEW_SYSTEM_PROMPT,
    messages: [{ role: "user", content: `독자: ${input.context.intendedReader}\n검색 의도: ${input.context.searchIntent}\n검토 순서: ${input.sequence}\n\n근거 번들:\n${evidence}\n\n결정적 감사:\n${deterministic}\n\n<title>${input.content.title}</title>\n<meta>${input.content.metaDescription}</meta>\n<body>${input.content.bodyMd}</body>` }],
  }, input.signal ? { signal: input.signal } : undefined);
  const block = response.content.find((item) => item.type === "text");
  return block?.type === "text" ? block.text : "";
}

async function repairWithClaude(input: Parameters<EditorialReviewDependencies["repair"]>[0]): Promise<string> {
  const response = await anthropic().messages.create({
    model: DRAFT_MODEL_ID,
    max_tokens: 4_000,
    output_config: DRAFT_OUTPUT_CONFIG,
    system: `당신은 편집 finding만 한 번 최소 수정하는 patch 생성기입니다. 전체 글을 다시 쓰지 않습니다. 기존의 지원되는 사실, 링크, 코드, 표, 헤딩과 순서를 보존합니다. 새 사실·수치·경험을 만들지 않습니다.
<patches> 안에 JSON 배열만 반환합니다. operation은 replace_title, replace_meta, replace_text, delete_text, append_section, replace_section, delete_section, move_section_before 중 하나입니다. replace_text/delete_text는 정확한 짧은 원문 target을 사용합니다. 섹션 삭제는 targetHeading, 섹션 이동은 targetHeading과 beforeHeading을 사용합니다. 섹션 patch는 heading, markdown, replace_section이면 targetHeading을 사용합니다.`,
    messages: [{ role: "user", content: `finding:\n${JSON.stringify(input.evaluation.findings)}\n\n허용 근거:\n${JSON.stringify(input.context.evidenceBundle.entries)}\n\n<title>${input.content.title}</title>\n<meta>${input.content.metaDescription}</meta>\n<body>${input.content.bodyMd}</body>` }],
  }, input.signal ? { signal: input.signal } : undefined);
  const block = response.content.find((item) => item.type === "text");
  return block?.type === "text" ? block.text : "";
}

export const defaultEditorialReviewDependencies: EditorialReviewDependencies = {
  evaluate: evaluateWithClaude,
  repair: repairWithClaude,
};

function sameContent(a: RepairContent, b: RepairContent) {
  return a.title === b.title && a.metaDescription === b.metaDescription && a.bodyMd === b.bodyMd;
}
