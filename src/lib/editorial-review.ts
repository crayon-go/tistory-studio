import { anthropic, completedModelText, DRAFT_MODEL_ID, DRAFT_OUTPUT_CONFIG } from "./anthropic";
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
import { runModelRequest } from "./model-request";

export interface EditorialContext {
  intendedReader: string;
  searchIntent: string;
  evidenceBundle: ContentEvidenceBundle;
  collectionErrors?: string[];
  generationModelId?: string | null;
  deterministicAudit: ContentSafetyAudit;
}

export interface EditorialModelIdentity {
  status: "same_model" | "different_model" | "unverified";
  generationModelId: string | null;
  reviewModelId: string;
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

interface EditorialPatchResponse {
  patches: EditorialPatch[];
  reasons: string[];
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
  modelIdentity: EditorialModelIdentity;
  initial: EditorialEvaluation;
  final: EditorialEvaluation;
  initialContent: RepairContent;
  content: RepairContent;
  repair: EditorialRepairReceipt | null;
  changed: boolean;
}

interface ServedEvaluation {
  evaluation: EditorialEvaluation;
  servedModelId: string;
}

export interface EditorialReviewDependencies {
  evaluate: (input: {
    content: RepairContent;
    context: EditorialContext;
    modelId: string;
    independenceMode: EditorialIndependenceMode;
    sequence: 1 | 2;
    signal?: AbortSignal;
  }) => Promise<string | EditorialEvaluation | ServedEvaluation>;
  repair: (input: {
    content: RepairContent;
    context: EditorialContext;
    evaluation: EditorialEvaluation;
    signal?: AbortSignal;
  }) => Promise<string | EditorialPatchResponse>;
  now?: () => string;
  model?: () => { modelId: string; independenceMode: EditorialIndependenceMode };
}

export function editorialModelSelection(
  generationModelId: string | null = null,
  modelId = process.env.EDITORIAL_REVIEW_MODEL_ID?.trim() || DRAFT_MODEL_ID
): { modelId: string; independenceMode: EditorialIndependenceMode; modelIdentity: EditorialModelIdentity } {
  // Application profile ARNs are opaque routing identities, not model identities.
  const namedModel = (id: string | null) => {
    const name = id?.trim().replace(/^arn:[^:]+:bedrock:[^:]*:[^:]*:(?:foundation-model|inference-profile)\//, "")
      .replace(/^(?:global|us|eu|apac)\./, "");
    return name?.match(/^(?:anthropic\.)?claude-(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:-v\d+:\d+)?$/);
  };
  const generator = namedModel(generationModelId);
  const reviewer = namedModel(modelId);
  let status: EditorialModelIdentity["status"] = "unverified";
  if (generator && reviewer) {
    if (generator[0] === reviewer[0]) status = "same_model";
    else if (generator.slice(1).join(":") !== reviewer.slice(1).join(":")) status = "different_model";
  }
  return {
    modelId,
    independenceMode: status === "different_model" ? "independent_model" : "same_model_fresh_context",
    modelIdentity: { status, generationModelId, reviewModelId: modelId },
  };
}

export async function runEditorialReview(
  input: { content: RepairContent; context: EditorialContext; signal?: AbortSignal },
  dependencies: EditorialReviewDependencies = defaultEditorialReviewDependencies
): Promise<EditorialReviewResult> {
  input.signal?.throwIfAborted();
  const now = dependencies.now ?? (() => new Date().toISOString());
  const selection = editorialModelSelection(input.context.generationModelId, dependencies.model?.().modelId);
  const baselineAudit = deterministicAudit(input.content, input.context.evidenceBundle, input.context.collectionErrors);
  const reviewContext = { ...input.context, deterministicAudit: baselineAudit };
  const first = await safeEvaluate(input.content, reviewContext, 1, selection, input.signal, dependencies);
  // Profile ARNs hide the model, so identity is judged from the model Bedrock actually served.
  const reported = first.servedModelId
    ? editorialModelSelection(input.context.generationModelId, first.servedModelId)
    : selection;
  const initial = enforceDeterministicBlocks(first.evaluation, baselineAudit);
  if (initial.verdict !== "REPAIRABLE") {
    return {
      ...reported,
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
  let receiptAudit = baselineAudit;
  try {
    const raw = await dependencies.repair({
      content: input.content,
      context: reviewContext,
      evaluation: initial,
      signal: input.signal,
    });
    input.signal?.throwIfAborted();
    if (typeof raw === "string") {
      patches = parseEditorialPatches(raw, (reason) => reasons.push(reason));
    } else {
      patches = raw.patches;
      reasons.push(...raw.reasons);
    }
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
        const trialAudit = deterministicAudit(trial, input.context.evidenceBundle, input.context.collectionErrors);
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
    input.signal?.throwIfAborted();
    if (error instanceof Error && error.name === "TimeoutError") throw error;
    reasons = [error instanceof Error ? error.message : String(error)];
    candidate = input.content;
  }

  const candidateAudit = deterministicAudit(candidate, input.context.evidenceBundle, input.context.collectionErrors);
  const repairedContext = { ...input.context, deterministicAudit: candidateAudit };
  let final = (await safeEvaluate(candidate, repairedContext, 2, selection, input.signal, dependencies)).evaluation;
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
    ...reported,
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
): Promise<{ evaluation: EditorialEvaluation; servedModelId?: string }> {
  try {
    const raw = await dependencies.evaluate({ content, context, sequence, signal, ...selection });
    signal?.throwIfAborted();
    if (typeof raw === "string") return { evaluation: normalizeEditorialEvaluation(parseEditorialEvaluation(raw)) };
    return "servedModelId" in raw ? raw : { evaluation: raw };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && error.name === "TimeoutError") throw error;
    return { evaluation: failClosedEditorialEvaluation(error) };
  }
}

function deterministicAudit(content: RepairContent, evidenceBundle: ContentEvidenceBundle, collectionErrors?: string[]): ContentSafetyAudit {
  const finalLead = composePublishMarkdown(content.bodyMd, content.metaDescription).markdown
    .split(/\n{2,}/).map((part) => part.trim()).find(Boolean) ?? "";
  return auditContentSafety({
    title: content.title,
    metaDescription: content.metaDescription,
    bodyMd: content.bodyMd,
    finalLead,
    evidenceBundle,
    collectionErrors,
    strict: true,
  });
}

export function parseEditorialPatches(text: string, onInvalid?: (reason: string) => void): EditorialPatch[] {
  const raw = pickXmlTag(text, "patches");
  if (!raw) throw new Error("editorial repair response missing <patches>");
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 12) throw new Error("editorial patches must contain 1-12 operations");
  const patches = parsed.flatMap((value, index) => {
    try { return [validatePatch(value)]; }
    catch (error) {
      if (!onInvalid) throw error;
      onInvalid(`patch ${index + 1} 형식 거부: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  });
  if (patches.length === 0) throw new Error("유효한 편집 patch가 없습니다.");
  return patches;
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
특히 관찰을 원인의 증명으로 단정한 문장, 설정 이름 없이 확인만 요구하는 절차, 명령 대상/전제/예외 누락, 진행 중 중단을 완료 후 복구로 설명한 문장, 한도의 적용 단위 누락, 웹/앱/OS 범위 혼동, 인용이나 일부 문장 확인만으로 정확성을 보장하는 문장을 점검합니다. 제공된 발췌가 정확해도 누락된 문맥까지 확인했다는 뜻은 아닙니다. 확정할 근거가 부족하면 PASS를 주지 말고 필요한 검증을 구체적으로 적으세요.
트러블슈팅은 진단 자체가 필요한 기능 제공자를 꺼버리는 경우를 반드시 점검합니다. 예를 들어 자동완성을 검사하면서 언어 확장도 끄는 Extension Bisect는 동일한 기준으로 단순 정상/실패를 판정할 수 없습니다. 필수 확장이 꺼진 경우의 중단 조건이나 대체 격리 절차가 없으면 verification_incomplete로 지적하세요. 자동완성 목록이 보인다는 사실과 필요한 언어의 메서드/속성 후보가 정상이라는 사실도 구분해야 하며, 단어/스니펫만 보이는 경우를 확인하지 않고 '큰 문제가 아니다'라고 안심시키면 원인 단정으로 지적하세요.
반드시 <evaluation> 안에 JSON만 반환합니다. 형식: {"scores":{"taskCompletion":1,"factualDiscipline":1,"titleAlignment":1,"nonDeveloperFit":1,"naturalness":1,"structure":1},"findings":[{"code":"verification_incomplete","severity":"block","detail":"...","location":"..."}],"verdict":"PASS|REPAIRABLE|RESEARCH_REQUIRED|REJECTED","confidence":0.0}`;

async function evaluateWithClaude(input: Parameters<EditorialReviewDependencies["evaluate"]>[0]): Promise<ServedEvaluation> {
  const evidence = input.context.evidenceBundle.entries.map((entry) => `[${entry.type}:${entry.id}] ${entry.fact} (${entry.sourceUrl ?? entry.source})`).join("\n") || "(구조화 근거 없음)";
  const deterministic = JSON.stringify(input.context.deterministicAudit);
  return runModelRequest(async (signal) => {
    const response = await anthropic().messages.create({
      model: input.modelId,
      max_tokens: 3_000,
      output_config: DRAFT_OUTPUT_CONFIG,
      system: REVIEW_SYSTEM_PROMPT,
      messages: [{ role: "user", content: `독자: ${input.context.intendedReader}\n검색 의도: ${input.context.searchIntent}\n검토 순서: ${input.sequence}\n\n근거 번들:\n${evidence}\n\ncollection_errors (수집 실패는 확인 완료가 아님):\n${JSON.stringify(input.context.collectionErrors ?? null)}\n\n결정적 감사:\n${deterministic}\n\n<title>${input.content.title}</title>\n<meta>${input.content.metaDescription}</meta>\n<body>${input.content.bodyMd}</body>` }],
    }, { signal, maxRetries: 0 });
    return {
      evaluation: normalizeEditorialEvaluation(parseEditorialEvaluation(completedModelText(response))),
      servedModelId: response.model,
    };
  }, { signal: input.signal });
}

async function repairWithClaude(input: Parameters<EditorialReviewDependencies["repair"]>[0]): Promise<EditorialPatchResponse> {
  return runModelRequest(async (signal) => {
    const response = await anthropic().messages.create({
      model: DRAFT_MODEL_ID,
      max_tokens: 8_000,
      output_config: DRAFT_OUTPUT_CONFIG,
      system: `당신은 편집 finding만 한 번 최소 수정하는 patch 생성기입니다. 전체 글을 다시 쓰지 않습니다. 기존의 지원되는 사실, 링크, 코드, 표, 헤딩과 순서를 보존합니다. 새 사실·수치·경험을 만들지 않습니다.
<patches> 안에 JSON 배열만 반환합니다. operation은 replace_title, replace_meta, replace_text, delete_text, append_section, replace_section, delete_section, move_section_before 중 하나입니다. replace_text/delete_text는 정확한 짧은 원문 target을 사용합니다. 섹션 삭제는 targetHeading, 섹션 이동은 targetHeading과 beforeHeading을 사용합니다. 섹션 patch는 heading, markdown, replace_section이면 targetHeading을 사용합니다.
응답 예: <patches>[{"operation":"replace_text","target":"정확한 원문 한 문장","replacement":"같은 문맥의 수정 문장"}]</patches>
설명이나 계획을 먼저 쓰지 말고 <patches>로 시작하세요. 산문 한 문장의 교체에는 replace_text를 사용하고 줄바꿈·헤딩·표·코드 변경을 섞지 마세요. 필요한 단락을 추가하려면 replace_section으로 원문 구조를 보존한 섹션을 반환하세요.`,
      messages: [{ role: "user", content: `finding:\n${JSON.stringify(input.evaluation.findings)}\n\n허용 근거:\n${JSON.stringify(input.context.evidenceBundle.entries)}\n\ncollection_errors:\n${JSON.stringify(input.context.collectionErrors ?? null)}\n\n<title>${input.content.title}</title>\n<meta>${input.content.metaDescription}</meta>\n<body>${input.content.bodyMd}</body>` }],
    }, { signal, maxRetries: 0 });
    const reasons: string[] = [];
    const patches = parseEditorialPatches(completedModelText(response), (reason) => reasons.push(reason));
    return { patches, reasons };
  }, { signal: input.signal });
}

export const defaultEditorialReviewDependencies: EditorialReviewDependencies = {
  evaluate: evaluateWithClaude,
  repair: repairWithClaude,
};

function sameContent(a: RepairContent, b: RepairContent) {
  return a.title === b.title && a.metaDescription === b.metaDescription && a.bodyMd === b.bodyMd;
}
