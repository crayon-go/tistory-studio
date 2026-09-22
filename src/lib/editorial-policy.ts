import { createHash } from "node:crypto";
import { pickXmlTag } from "./llm-output";

export const EDITORIAL_RUBRIC_VERSION = "2026-07-editorial-v1";
export const EDITORIAL_MIN_CONFIDENCE = 0.7;

export const EDITORIAL_SCORE_KEYS = [
  "taskCompletion",
  "factualDiscipline",
  "titleAlignment",
  "nonDeveloperFit",
  "naturalness",
  "structure",
] as const;

export const EDITORIAL_FINDING_CODES = [
  "cause_overstated",
  "setting_semantics_unclear",
  "verification_incomplete",
  "rollback_not_actionable",
  "comparison_axis_missing",
  "account_type_not_separated",
  "plan_name_may_be_stale",
  "generic_conclusion",
  "ai_template_repetition",
  "unsupported_generalization",
] as const;

export type EditorialScoreKey = typeof EDITORIAL_SCORE_KEYS[number];
export type EditorialFindingCode = typeof EDITORIAL_FINDING_CODES[number];
export type EditorialVerdict = "PASS" | "REPAIRABLE" | "RESEARCH_REQUIRED" | "REJECTED";
export type EditorialIndependenceMode = "independent_model" | "same_model_fresh_context";

export interface EditorialFinding {
  code: EditorialFindingCode;
  severity: "warn" | "block";
  detail: string;
  location?: string;
}

export interface EditorialEvaluation {
  scores: Record<EditorialScoreKey, number>;
  findings: EditorialFinding[];
  verdict: EditorialVerdict;
  confidence: number;
  validationError?: string;
}

export function editorialContentHash(content: {
  title: string;
  metaDescription: string | null;
  bodyMd: string | null;
}): string {
  return createHash("sha256")
    .update(JSON.stringify([content.title, content.metaDescription ?? "", content.bodyMd ?? ""]))
    .digest("hex");
}

export function parseEditorialEvaluation(text: string): EditorialEvaluation {
  const raw = pickXmlTag(text, "evaluation");
  if (!raw) throw new Error("editorial response missing <evaluation>");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("editorial evaluation is not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid editorial evaluation");
  const object = value as Record<string, unknown>;
  const scoresValue = object.scores;
  if (!scoresValue || typeof scoresValue !== "object" || Array.isArray(scoresValue)) throw new Error("invalid editorial scores");
  const scores = {} as Record<EditorialScoreKey, number>;
  for (const key of EDITORIAL_SCORE_KEYS) {
    const score = (scoresValue as Record<string, unknown>)[key];
    if (!Number.isInteger(score) || Number(score) < 1 || Number(score) > 5) throw new Error(`invalid editorial score: ${key}`);
    scores[key] = Number(score);
  }
  if (!Array.isArray(object.findings)) throw new Error("invalid editorial findings");
  const findings = object.findings.map((item): EditorialFinding => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("invalid editorial finding");
    const finding = item as Record<string, unknown>;
    const code = normalizeFindingCode(finding.code);
    const severity = normalizeFindingSeverity(finding.severity);
    if (!severity) throw new Error("invalid editorial finding severity");
    if (typeof finding.detail !== "string" || !finding.detail.trim()) throw new Error("invalid editorial finding detail");
    if (finding.location !== undefined && typeof finding.location !== "string") throw new Error("invalid editorial finding location");
    return {
      code,
      severity,
      detail: code === finding.code
        ? finding.detail.trim()
        : `[${String(finding.code)}] ${finding.detail.trim()}`,
      location: typeof finding.location === "string" ? finding.location.trim() : undefined,
    };
  });
  const verdicts: EditorialVerdict[] = ["PASS", "REPAIRABLE", "RESEARCH_REQUIRED", "REJECTED"];
  if (!verdicts.includes(object.verdict as EditorialVerdict)) throw new Error("invalid editorial verdict");
  if (typeof object.confidence !== "number" || !Number.isFinite(object.confidence) || object.confidence < 0 || object.confidence > 1) {
    throw new Error("invalid editorial confidence");
  }
  return { scores, findings, verdict: object.verdict as EditorialVerdict, confidence: object.confidence };
}

function normalizeFindingCode(value: unknown): EditorialFindingCode {
  if (typeof value === "string" && (EDITORIAL_FINDING_CODES as readonly string[]).includes(value)) {
    return value as EditorialFindingCode;
  }
  const code = typeof value === "string" ? value.toLowerCase() : "";
  if (/rollback|restore|recovery|undo/.test(code)) return "rollback_not_actionable";
  if (/success|verify|validation|check/.test(code)) return "verification_incomplete";
  if (/cause|causal|root/.test(code)) return "cause_overstated";
  if (/setting|config|semantic/.test(code)) return "setting_semantics_unclear";
  if (/compar|axis/.test(code)) return "comparison_axis_missing";
  if (/account|workspace|organization/.test(code)) return "account_type_not_separated";
  if (/plan|pricing|stale|fresh/.test(code)) return "plan_name_may_be_stale";
  if (/conclusion|ending|summary/.test(code)) return "generic_conclusion";
  if (/template|formula|ai[_-]?style/.test(code)) return "ai_template_repetition";
  if (/general|frequency|overclaim/.test(code)) return "unsupported_generalization";
  return "verification_incomplete";
}

function normalizeFindingSeverity(value: unknown): EditorialFinding["severity"] | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (["warn", "warning", "info", "minor", "medium"].includes(normalized)) return "warn";
  if (["block", "blocking", "error", "critical", "high", "major"].includes(normalized)) return "block";
  return null;
}

export function failClosedEditorialEvaluation(error: unknown): EditorialEvaluation {
  const message = error instanceof Error ? error.message : String(error);
  return {
    scores: Object.fromEntries(EDITORIAL_SCORE_KEYS.map((key) => [key, 1])) as Record<EditorialScoreKey, number>,
    findings: [{ code: "verification_incomplete", severity: "block", detail: `독립 편집 평가를 신뢰할 수 없음: ${message}` }],
    verdict: "RESEARCH_REQUIRED",
    confidence: 0,
    validationError: message,
  };
}

export function normalizeEditorialEvaluation(value: EditorialEvaluation): EditorialEvaluation {
  if (value.confidence < EDITORIAL_MIN_CONFIDENCE) {
    return failClosedEditorialEvaluation(`confidence ${value.confidence.toFixed(2)} < ${EDITORIAL_MIN_CONFIDENCE.toFixed(2)}`);
  }
  if (value.verdict === "PASS" && value.findings.some((finding) => finding.severity === "block")) {
    return {
      ...value,
      verdict: "RESEARCH_REQUIRED",
      validationError: "editorial PASS contradicts blocking findings",
    };
  }
  return value;
}
