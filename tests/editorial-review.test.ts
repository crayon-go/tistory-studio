import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { CONTENT_POLICY_VERSION, type ContentEvidenceBundle } from "../src/lib/content-policy";
import { editorialModelSelection, runEditorialReview } from "../src/lib/editorial-review";
import { normalizeEditorialEvaluation, parseEditorialEvaluation } from "../src/lib/editorial-policy";

const evidence: ContentEvidenceBundle = { policyVersion: CONTENT_POLICY_VERSION, collectedAt: "2026-07-12", entries: [] };
const scores = { taskCompletion: 4, factualDiscipline: 4, titleAlignment: 4, nonDeveloperFit: 4, naturalness: 4, structure: 4 };
const pass = evaluation("PASS", [], 0.9);

function evaluation(verdict: string, findings: unknown[], confidence: number) {
  return `<evaluation>${JSON.stringify({ scores, findings, verdict, confidence })}</evaluation>`;
}

function context(title: string, bodyMd: string) {
  return {
    content: { title, metaDescription: `${title}에서 확인할 기준과 안전한 실행 순서를 비개발자도 이해할 수 있게 설명합니다.`, bodyMd },
    context: {
      intendedReader: "비개발자",
      searchIntent: title,
      evidenceBundle: evidence,
      deterministicAudit: {
        policyVersion: CONTENT_POLICY_VERSION,
        strict: true,
        findings: [],
        qualityState: "PASSED" as const,
        auditedAt: "2026-07-12",
      },
    },
  };
}

function deps(first: string, patches: unknown[], second = pass) {
  let reviews = 0;
  let repairs = 0;
  return {
    counters: () => ({ reviews, repairs }),
    dependencies: {
      evaluate: async () => (++reviews === 1 ? first : second),
      repair: async () => { repairs++; return `<patches>${JSON.stringify(patches)}</patches>`; },
      model: () => ({ modelId: "review-model", independenceMode: "independent_model" as const }),
      now: () => "2026-07-12T00:00:00.000Z",
    },
  };
}

describe("independent editorial review", () => {
  it("keeps critical collection failures in baseline, patch-trial, and final audits", async () => {
    const input = context("도구 선택 기준 안내", "선택 기준을 확인합니다.");
    const collectionErrors = ["https://docs.example.invalid/policy missing critical selector: #account-limits"];
    let sequence = 0;
    const result = await runEditorialReview({ ...input, context: { ...input.context, collectionErrors } }, {
      evaluate: async ({ context }) => {
        assert.ok(context.deterministicAudit.findings.some((finding) => finding.code === "critical_official_evidence_incomplete" && finding.level === "block"));
        return ++sequence === 1 ? evaluation("REPAIRABLE", [], 0.9) : pass;
      },
      repair: async () => '<patches>[{"operation":"replace_text","target":"선택 기준을 확인합니다.","replacement":"상황에 맞는 선택 기준을 확인합니다."}]</patches>',
    });
    assert.equal(result.repair?.outcome, "applied");
    assert.ok(result.repair.deterministicAudit.findings.some((finding) => finding.code === "critical_official_evidence_incomplete"));
    assert.equal(result.final.verdict, "RESEARCH_REQUIRED");
    assert.equal(sequence, 2);
  });

  it("keeps fresh collection-error audit in a malformed repair receipt", async () => {
    const input = context("도구 선택 기준 안내", "선택 기준을 확인합니다.");
    const collectionErrors = ["https://docs.example.invalid/policy critical selector exceeds excerpt budget (100): #account-limits"];
    let sequence = 0;
    const result = await runEditorialReview({ ...input, context: { ...input.context, collectionErrors } }, {
      evaluate: async () => ++sequence === 1 ? evaluation("REPAIRABLE", [], 0.9) : pass,
      repair: async () => "not patches",
    });
    assert.equal(result.repair?.outcome, "malformed");
    assert.ok(result.repair.deterministicAudit.findings.some((finding) => finding.code === "critical_official_evidence_incomplete"));
    assert.equal(result.final.verdict, "RESEARCH_REQUIRED");
  });

  it("rejects contradictory PASS with normalized blocking findings without inventing a score threshold", async () => {
    for (const severity of ["block", "blocking", "critical", "high"]) {
      const result = await runEditorialReview(context("도구 사용 기준 안내", "도구 사용 기준을 설명합니다."), {
        evaluate: async () => evaluation("PASS", [{ code: "verification_incomplete", severity, detail: "Missing verification" }], 0.95),
        repair: async () => { throw new Error("contradictory PASS must not enter repair"); },
      });
      assert.equal(result.final.verdict, "RESEARCH_REQUIRED");
      assert.match(result.final.validationError ?? "", /contradicts blocking/);
      assert.equal(result.final.findings[0].detail, "Missing verification");
    }
    const lowScores = { ...scores, taskCompletion: 1, factualDiscipline: 2 };
    const parsed = parseEditorialEvaluation(`<evaluation>${JSON.stringify({ scores: lowScores, findings: [], verdict: "PASS", confidence: 0.9 })}</evaluation>`);
    assert.equal(normalizeEditorialEvaluation(parsed).verdict, "PASS");
  });

  it("rejects contradictory PASS after repair too", async () => {
    const fake = deps(evaluation("REPAIRABLE", [{ code: "generic_conclusion", severity: "warn", detail: "Revise ending" }], 0.9), [
      { operation: "replace_text", target: "선택 기준을 확인합니다.", replacement: "상황에 맞는 선택 기준을 확인합니다." },
    ], evaluation("PASS", [{ code: "verification_incomplete", severity: "block", detail: "Still incomplete" }], 0.9));
    const result = await runEditorialReview(context("도구 선택 기준 안내", "선택 기준을 확인합니다."), fake.dependencies);
    assert.equal(result.repair?.outcome, "applied");
    assert.equal(result.final.verdict, "RESEARCH_REQUIRED");
    assert.match(result.final.validationError ?? "", /contradicts blocking/);
  });

  it("rejects a malformed table patch without discarding an independent safe prose correction", async () => {
    const initial = evaluation("REPAIRABLE", [{ code: "cause_overstated", severity: "block", detail: "원인 단정" }], 0.9);
    const fake = deps(initial, [
      { operation: "replace_text", target: "| 상태 | 설명 |", replacement: "| 상태 | 설명 |\n| 후보 | 점검 |" },
      { operation: "replace_text", target: "단서를 원인으로 단정합니다.", replacement: "단서는 추가 확인에 사용합니다." },
    ]);
    const result = await runEditorialReview(context("동작 확인", "## 점검\n\n단서를 원인으로 단정합니다.\n\n| 상태 | 설명 |\n|---|---|\n| 후보 | 확인 |"), fake.dependencies);
    assert.equal(result.repair?.outcome, "applied");
    assert.equal(result.repair?.patches.length, 1);
    assert.match(result.repair!.reasons.join(" "), /형식 거부/);
    assert.match(result.content.bodyMd, /단서는 추가 확인에 사용합니다/);
    assert.match(result.content.bodyMd, /\| 상태 \| 설명 \|\n\|---\|---\|/);
    assert.equal(fake.counters().reviews, 2);
  });
  it("normalizes common reviewer severity vocabulary", () => {
    const parsed = parseEditorialEvaluation(evaluation("REPAIRABLE", [
      { code: "generic_conclusion", severity: "warning", detail: "결론이 일반적" },
      { code: "verification_incomplete", severity: "critical", detail: "검증 절차가 없음" },
    ], 0.9));
    assert.deepEqual(parsed.findings.map((finding) => finding.severity), ["warn", "block"]);
  });

  it("maps a more specific reviewer code without discarding the evaluation", () => {
    const parsed = parseEditorialEvaluation(evaluation("REPAIRABLE", [
      { code: "success_criteria_missing", severity: "high", detail: "성공 기준이 없음" },
    ], 0.88));
    assert.equal(parsed.verdict, "REPAIRABLE");
    assert.equal(parsed.findings[0].code, "verification_incomplete");
    assert.match(parsed.findings[0].detail, /success_criteria_missing/);
  });

  it("repairs Canary 151 cause overstatement and verification exactly once", async () => {
    const first = evaluation("REPAIRABLE", [
      { code: "cause_overstated", severity: "block", detail: "원인을 단정함" },
      { code: "verification_incomplete", severity: "block", detail: "성공 확인이 없음" },
    ], 0.93);
    const fake = deps(first, [
      { operation: "replace_text", target: "원인은 설정 충돌입니다.", replacement: "설정 충돌은 확인할 원인 중 하나입니다." },
      { operation: "append_section", heading: "정상 동작 확인", markdown: "설정을 적용한 뒤 기능을 다시 실행해 기대한 결과가 나오는지 확인합니다." },
    ]);
    const result = await runEditorialReview(context("VS Code 자동완성 설정 안내", "원인은 설정 충돌입니다."), fake.dependencies);
    assert.equal(result.final.verdict, "PASS", JSON.stringify(result.repair));
    assert.equal(result.repair?.outcome, "applied", JSON.stringify(result.repair));
    assert.deepEqual(fake.counters(), { reviews: 2, repairs: 1 });
  });

  it("routes Canary 152 stale plan research separately from account comparison repair", async () => {
    let repairs = 0;
    const stale = await runEditorialReview(context("Gemini 계정별 플랜 비교 안내", "개인과 업무용 플랜을 설명합니다."), {
      evaluate: async () => evaluation("RESEARCH_REQUIRED", [
        { code: "comparison_axis_missing", severity: "block", detail: "같은 비교 축이 없음" },
        { code: "plan_name_may_be_stale", severity: "block", detail: "현재 플랜 이름의 공식 확인 필요" },
        { code: "account_type_not_separated", severity: "warn", detail: "개인과 조직 계정을 분리해야 함" },
      ], 0.91),
      repair: async () => { repairs++; return ""; },
    });
    assert.equal(stale.final.verdict, "RESEARCH_REQUIRED");
    assert.equal(repairs, 0);
  });

  it("repairs Canary 153 rollback and platform criteria with one patch pass", async () => {
    const first = evaluation("REPAIRABLE", [
      { code: "rollback_not_actionable", severity: "block", detail: "복구 기준이 없음" },
      { code: "setting_semantics_unclear", severity: "warn", detail: "플랫폼별 설정 의미가 불명확" },
    ], 0.88);
    const fake = deps(first, [{
      operation: "append_section", heading: "플랫폼 확인과 되돌리기",
      markdown: "Windows와 macOS에서 설정 위치를 먼저 구분합니다. 실패하면 기록해 둔 원래 값으로 되돌린 뒤 다시 실행합니다.",
    }]);
    const result = await runEditorialReview(context("도구 설정 변경과 복구 기준", "설정을 변경한 뒤 결과를 확인합니다."), fake.dependencies);
    assert.equal(result.final.verdict, "PASS", JSON.stringify(result.repair));
    assert.equal(fake.counters().repairs, 1);
  });

  it("fails closed on malformed and low-confidence responses", async () => {
    for (const response of ["not xml", evaluation("PASS", [], 0.4)]) {
      const result = await runEditorialReview(context("도구 사용 기준 안내", "도구 사용 기준을 설명합니다."), {
        evaluate: async () => response,
        repair: async () => "",
      });
      assert.equal(result.final.verdict, "RESEARCH_REQUIRED");
      assert.equal(result.final.confidence, 0);
    }
  });

  it("rejects a repair that introduces a new deterministic block and never repairs twice", async () => {
    const first = evaluation("REPAIRABLE", [{ code: "generic_conclusion", severity: "block", detail: "결론이 일반적" }], 0.9);
    const fake = deps(first, [{ operation: "append_section", heading: "다음 단계", markdown: "이 작업은 5분 안에 반드시 끝납니다." }]);
    const result = await runEditorialReview(context("도구 선택 기준 안내", "선택 기준을 확인합니다."), fake.dependencies);
    assert.equal(result.repair?.outcome, "guard_rejected");
    assert.equal(result.final.verdict, "RESEARCH_REQUIRED");
    assert.deepEqual(fake.counters(), { reviews: 2, repairs: 1 });
  });

  it("supports safe section deletion and movement aliases", async () => {
    const first = evaluation("REPAIRABLE", [
      { code: "ai_template_repetition", severity: "warn", detail: "중복 섹션" },
    ], 0.9);
    const body = [
      "## 해결 순서", "내용", "## 함께 보면 좋은 글", "- [링크](https://example.test)",
      "## 중복 요약", "중복 설명", "## 결론", "결론 내용",
    ].join("\n\n");
    const fake = deps(first, [
      { operation: "move_section", targetHeading: "중복 요약", beforeHeading: "함께 보면 좋은 글" },
    ]);
    const result = await runEditorialReview(context("콘텐츠 섹션 구성 안내", body), fake.dependencies);
    assert.equal(result.repair?.outcome, "applied");
    assert.ok(result.content.bodyMd.indexOf("## 중복 요약") < result.content.bodyMd.indexOf("## 함께 보면 좋은 글"));
    assert.match(result.content.bodyMd, /\[링크\]\(https:\/\/example\.test\)/);
  });

  it("normalizes common patch field aliases and infers a missing operation", async () => {
    const first = evaluation("REPAIRABLE", [
      { code: "ai_template_repetition", severity: "warn", detail: "섹션 위치가 어색함" },
    ], 0.9);
    const body = ["## 본문", "내용", "## 관련 글", "링크", "## 보충", "보충 내용"].join("\n\n");
    const fake = deps(first, [
      { sourceHeading: "보충", before: "관련 글" },
    ]);
    const result = await runEditorialReview(context("콘텐츠 흐름 안내", body), fake.dependencies);
    assert.equal(result.repair?.outcome, "applied");
    assert.ok(result.content.bodyMd.indexOf("## 보충") < result.content.bodyMd.indexOf("## 관련 글"));
  });

  it("keeps safe patches when another patch would introduce a deterministic block", async () => {
    const first = evaluation("REPAIRABLE", [
      { code: "unsupported_generalization", severity: "warn", detail: "일반화" },
      { code: "ai_template_repetition", severity: "warn", detail: "중복" },
    ], 0.9);
    const body = [
      "## 원인 격리", "대부분 이 설정이 원인입니다.",
      "## 성공 확인", "같은 입력으로 다시 실행해 결과를 확인합니다.",
      "## 되돌리기", "변경한 값을 원래 값으로 복구합니다.",
    ].join("\n\n");
    const fake = deps(first, [
      { operation: "replace_text", target: "대부분 이 설정이 원인입니다.", replacement: "이 설정은 확인할 원인 중 하나입니다." },
      { operation: "delete_section", targetHeading: "성공 확인" },
    ], evaluation("REPAIRABLE", [
      { code: "verification_incomplete", severity: "warn", detail: "추가 확인 필요" },
    ], 0.85));
    const result = await runEditorialReview(context("설정 문제 해결 안내", body), fake.dependencies);
    assert.equal(result.repair?.outcome, "applied", JSON.stringify(result.repair));
    assert.match(result.content.bodyMd, /확인할 원인 중 하나/);
    assert.match(result.content.bodyMd, /## 성공 확인/);
    assert.equal(result.final.verdict, "RESEARCH_REQUIRED");
    assert.match(result.repair?.reasons.join(" ") ?? "", /patch 2 거부/);
  });

  it("cannot return PASS while a deterministic block remains", async () => {
    const input = context("오류 해결 안내", "설정 값을 바꾸면 문제가 해결됩니다.");
    const result = await runEditorialReview(input, {
      evaluate: async () => pass,
      repair: async () => "",
    });
    assert.equal(result.final.verdict, "RESEARCH_REQUIRED");
    assert.equal(result.final.findings.some((finding) => finding.severity === "block"), true);
  });
});

describe("editorial model selection", () => {
  const original = process.env.EDITORIAL_REVIEW_MODEL_ID;
  afterEach(() => {
    if (original === undefined) delete process.env.EDITORIAL_REVIEW_MODEL_ID;
    else process.env.EDITORIAL_REVIEW_MODEL_ID = original;
  });

  it("does not mistake an arbitrary reviewer identifier for verified independence", () => {
    process.env.EDITORIAL_REVIEW_MODEL_ID = "independent-reviewer";
    assert.deepEqual(editorialModelSelection(), {
      modelId: "independent-reviewer", independenceMode: "same_model_fresh_context",
      modelIdentity: { status: "unverified", generationModelId: null, reviewModelId: "independent-reviewer" },
    });
  });

  it("compares actual generation identity, not the current generation default", () => {
    process.env.EDITORIAL_REVIEW_MODEL_ID = "global.anthropic.claude-sonnet-4-6";
    const same = editorialModelSelection("us.anthropic.claude-sonnet-4-6");
    assert.equal(same.independenceMode, "same_model_fresh_context");
    assert.equal(same.modelIdentity.status, "same_model");
    const different = editorialModelSelection("global.anthropic.claude-opus-5");
    assert.equal(different.independenceMode, "independent_model");
    assert.equal(different.modelIdentity.status, "different_model");
    assert.equal(editorialModelSelection().modelIdentity.status, "unverified");
  });

  it("keeps unequal opaque Bedrock profiles and unresolved aliases unverified", () => {
    const opaque = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/";
    for (const [generator, reviewer] of [
      [`${opaque}generator`, `${opaque}reviewer`],
      [`${opaque}same`, `${opaque}same`],
      [`${opaque}generator`, "global.anthropic.claude-opus-5"],
      ["global.anthropic.claude-sonnet-4-6", "global.anthropic.claude-sonnet-4-6-20260217-v1:0"],
    ]) {
      const selection = editorialModelSelection(generator, reviewer);
      assert.equal(selection.independenceMode, "same_model_fresh_context");
      assert.equal(selection.modelIdentity.status, "unverified");
    }
  });

  it("recognizes named foundation model ARNs and regional system profiles", () => {
    const selection = editorialModelSelection(
      "arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-4-6",
      "arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.anthropic.claude-opus-5"
    );
    assert.equal(selection.independenceMode, "independent_model");
  });

  it("judges opaque profile ARNs by the model Bedrock actually served", async () => {
    const opaque = "arn:aws:bedrock:ap-northeast-2:123456789012:application-inference-profile/";
    const input = context("도구 선택 기준 안내", "선택 기준을 확인합니다.");
    const run = (servedModelId: string) => runEditorialReview(
      { ...input, context: { ...input.context, generationModelId: "claude-opus-5-5" } },
      {
        evaluate: async ({ modelId }) => {
          assert.equal(modelId, `${opaque}reviewer`);
          return { evaluation: normalizeEditorialEvaluation(parseEditorialEvaluation(pass)), servedModelId };
        },
        repair: async () => assert.fail("PASS must not repair"),
        model: () => ({ modelId: `${opaque}reviewer`, independenceMode: "same_model_fresh_context" as const }),
      }
    );
    const different = await run("claude-sonnet-5-5");
    assert.equal(different.independenceMode, "independent_model");
    assert.deepEqual(different.modelIdentity, {
      status: "different_model", generationModelId: "claude-opus-5-5", reviewModelId: "claude-sonnet-5-5",
    });
    assert.equal((await run("claude-opus-5-5")).modelIdentity.status, "same_model");
  });
});
