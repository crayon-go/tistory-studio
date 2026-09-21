import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  repairPreservationViolations,
  runContentRepair,
  tidyTitle,
  applyDeterministicTargetedRepairs,
  type RepairContent,
} from "../src/lib/content-repair";
import { deriveContentQualityState } from "../src/lib/content-safety";
import { CONTENT_POLICY_VERSION, type ContentEvidenceBundle } from "../src/lib/content-policy";

const emptyEvidence: ContentEvidenceBundle = {
  policyVersion: CONTENT_POLICY_VERSION,
  collectedAt: "2026-07-12T00:00:00.000Z",
  entries: [],
};

function input(content: RepairContent) {
  return { content, evidenceBundle: emptyEvidence };
}

describe("closed-loop content repair", () => {
  it("rejects only explicit reject-class findings", () => {
    assert.equal(deriveContentQualityState([{ code: "task_flow_rollback", level: "block", area: "body", detail: "missing" }], true), "RESEARCH_REQUIRED");
    assert.equal(deriveContentQualityState([{ code: "ymyl_personalized_advice", level: "block", area: "body", detail: "unsafe" }], true), "REJECTED");
  });
  it("removes unsupported 151-style timing and passes after re-audit", async () => {
    const result = await runContentRepair(input({
      title: "Ollama 응답 속도 안내",
      metaDescription: "Ollama 응답 속도에 영향을 주는 조건을 설명합니다.",
      bodyMd: "Ollama 응답은 5~10초 안에 나옵니다. 기기와 모델에 따라 결과가 달라질 수 있습니다.",
    }), {
      rewrite: async ({ content }) => ({ ...content, bodyMd: content.bodyMd.replace("5~10초 안에 나옵니다", "기기와 모델 조건에 따라 달라집니다") }),
    });
    assert.equal(result.changed, true);
    assert.equal(result.audit.findings.some((finding) => finding.code === "unsupported_timing" && finding.level === "block"), false);
    assert.ok(["PASSED", "PASSED_WITH_WARNINGS"].includes(result.qualityState));
  });

  it("routes 152-style commercial comparison without official evidence to research", async () => {
    let rewrites = 0;
    const result = await runContentRepair(input({
      title: "Gemini 무료 vs 유료 플랜 비교",
      metaDescription: "Gemini 플랜 선택 기준을 비교합니다.",
      bodyMd: "| 비교 축 | 무료 | 유료 |\n|---|---|---|\n| 대상 | 개인 | 업무 |",
    }), {
      rewrite: async ({ content }) => { rewrites++; return content; },
      fetchEvidence: async () => ({ entries: [], errors: ["official source unavailable"] }),
    });
    assert.equal(result.qualityState, "RESEARCH_REQUIRED");
    assert.equal(rewrites, 0);
    assert.equal(result.attempts[0].result, "research_required");
  });

  it("repairs a 153-style troubleshooting flow missing rollback", async () => {
    const body = [
      "## 원인 진단",
      "오류 원인을 먼저 확인합니다.",
      "",
      "1. 먼저 설정을 확인합니다.",
      "",
      "## 성공 확인",
      "명령을 재실행해 정상 동작 결과를 확인합니다.",
    ].join("\n");
    const result = await runContentRepair(input({
      title: "VS Code 오류 해결 절차",
      metaDescription: "VS Code 오류의 원인을 격리하고 해결 결과를 확인하는 절차입니다.",
      bodyMd: body,
    }), {
      rewrite: async ({ content }) => content,
      patchTaskFlow: async () => [{
        operation: "append_section",
        heading: "실패하면 복구하기",
        markdown: "변경한 설정을 원래 값으로 되돌립니다.",
      }],
    });
    assert.equal(result.changed, true);
    assert.equal(result.audit.findings.some((finding) => finding.code === "task_flow_rollback"), false);
    assert.ok(["PASSED", "PASSED_WITH_WARNINGS"].includes(result.qualityState));
  });

  it("stops at two content attempts and routes repairable exhaustion to research", async () => {
    let calls = 0;
    const repeated = "같은 설명을 반복하는 긴 문단으로 새로운 절차나 판단 기준을 제공하지 않아 자동 수리가 필요한 내용입니다. 독자가 실행할 수 있는 정보도 없습니다.";
    const result = await runContentRepair(input({
      title: "도구 설치 기록",
      metaDescription: "도구 설치 과정을 설명합니다.",
      bodyMd: [repeated, repeated, repeated].join("\n\n"),
    }), {
      rewrite: async ({ content }) => {
        calls++;
        return { ...content, bodyMd: `${content.bodyMd}\n\n\`\`\`bash\ncommand` };
      },
    });
    assert.equal(calls, 2);
    assert.equal(result.attempts.length, 2);
    assert.equal(result.attempts.every((attempt) => attempt.result === "guard_rejected"), true);
    assert.equal(result.qualityState, "RESEARCH_REQUIRED");
  });

  it("records an official evidence receipt and avoids hollow rewriting", async () => {
    let rewrites = 0;
    const result = await runContentRepair(input({
      title: "Gemini 무료 vs 유료 요금 비교",
      metaDescription: "Gemini 요금과 플랜 차이를 비교합니다.",
      bodyMd: "| 비교 축 | 무료 | 유료 |\n|---|---|---|\n| 가격 | 0원 | 20달러 |",
    }), {
      rewrite: async ({ content }) => { rewrites++; return content; },
      fetchEvidence: async () => ({
        errors: [],
        entries: [{
          id: "gemini-plan",
          type: "OFFICIAL_SOURCE",
          source: "Google Gemini plans",
          sourceUrl: "https://example.test/gemini",
          fact: "Gemini 무료 가격 0원, 유료 가격 20달러 플랜",
          excerpt: "Official plan excerpt",
          retrievedAt: "2026-07-12T00:00:00.000Z",
        }],
      }),
    });
    assert.equal(rewrites, 0);
    assert.equal(result.evidenceBundle.entries.some((entry) => entry.id === "gemini-plan"), true);
    assert.equal(result.attempts[0].evidenceAdditions.length, 1);
    assert.ok(["PASSED", "PASSED_WITH_WARNINGS"].includes(result.qualityState));
  });

  it("preserves supported links, code, tables, headings, and facts", () => {
    const before = {
      title: "도구 안내",
      metaDescription: "안내입니다.",
      bodyMd: "## 설치\n\n[문서](https://example.test)\n\n| 가격 | 20달러 |\n|---|---|\n\n```bash\ntool --version\n```",
    };
    const after = { ...before, bodyMd: before.bodyMd.replace("20달러", "30달러") };
    const evidence: ContentEvidenceBundle = {
      ...emptyEvidence,
      entries: [{ id: "p", type: "OFFICIAL_SOURCE", source: "official", sourceUrl: "https://example.test", fact: "가격 20달러", retrievedAt: emptyEvidence.collectedAt }],
    };
    assert.ok(repairPreservationViolations(before, after, evidence).length > 0);
  });

  it("repairs timing contextually after an append-only task patch within two calls", async () => {
    const code = "```json\n{ \"editor.tabCompletion\": \"on\" }\n```";
    const table = "| 확인 항목 | 결과 |\n|---|---|\n| Tab 설정 | on |";
    const link = "[공식 문서](https://code.visualstudio.com/docs/editor/intellisense)";
    const body = [
      "## 원인 진단",
      "설정 충돌의 원인을 확인하면 30분 안에 해결할 수 있습니다.",
      "",
      table,
      "",
      code,
      "",
      link,
    ].join("\n");
    let fullRewrites = 0;
    const result = await runContentRepair(input({
      title: "VS Code Tab 자동완성 오류 해결",
      metaDescription: "VS Code Tab 자동완성 충돌을 확인하는 순서입니다.",
      bodyMd: body,
    }), {
      rewrite: async ({ content }) => {
        fullRewrites++;
        return { ...content, bodyMd: content.bodyMd.replace("설정 충돌의 원인을 확인하면 30분 안에 해결할 수 있습니다.", "설정 충돌의 원인부터 확인합니다.") };
      },
      patchTaskFlow: async () => [{
        operation: "append_section",
        heading: "순서대로 격리하고 복구하기",
        markdown: "1. 먼저 확장을 하나씩 확인합니다. 변경 후 Tab 자동완성이 정상 동작하는지 확인합니다. 실패하면 변경한 설정을 원래 값으로 되돌립니다.",
      }],
    });
    assert.equal(fullRewrites, 1);
    assert.equal(result.attempts.length, 2);
    assert.equal(result.content.bodyMd.includes("30분"), false);
    assert.equal(result.content.bodyMd.includes(code), true);
    assert.equal(result.content.bodyMd.includes(table), true);
    assert.equal(result.content.bodyMd.includes(link), true);
    assert.equal(result.content.bodyMd.startsWith("## 원인 진단"), true);
    assert.ok(["PASSED", "PASSED_WITH_WARNINGS"].includes(result.qualityState));
    assert.equal(result.attempts.some((attempt) => attempt.result === "applied"), true);
    assert.equal(result.attempts.some((attempt) => attempt.result === "patch_applied"), true);
  });

  it("leaves unsupported table text unchanged instead of damaging protected structure", async () => {
    const table = "| 항목 | 무료 | 유료 |\n|---|---|---|\n| 반복 사용 | 5회 이상이면 제한 | 제한 완화 |";
    let rewrites = 0;
    const result = await runContentRepair(input({
      title: "Gemini 무료와 유료 플랜 비교",
      metaDescription: "Gemini 무료와 유료 플랜을 같은 기준으로 비교합니다.",
      bodyMd: table,
    }), {
      rewrite: async ({ content }) => { rewrites++; return content; },
      fetchEvidence: async () => ({
        errors: [],
        entries: [1, 2, 3].map((index) => ({
          id: `gemini-${index}`,
          type: "OFFICIAL_SOURCE" as const,
          source: "Google Gemini",
          sourceUrl: `https://example.test/gemini/${index}`,
          fact: "Gemini 공식 가격 요금 무료 유료 플랜 안내",
          excerpt: "공식 플랜 안내",
          retrievedAt: "2026-07-12",
        })),
      }),
    });
    assert.equal(rewrites, 2);
    assert.equal(result.content.bodyMd, table);
    assert.equal(result.evidenceBundle.entries.filter((entry) => entry.id.startsWith("gemini-")).length, 3);
    assert.equal(result.attempts.some((attempt) => attempt.result === "evidence_fetched"), true);
    assert.equal(result.attempts.some((attempt) => attempt.result === "deterministic_applied"), false);
    assert.equal(result.qualityState, "RESEARCH_REQUIRED");
  });

  it("uses a contextual rewrite for unsupported title promises instead of injecting stock phrasing", async () => {
    const result = await runContentRepair(input({
      title: "슬랙 알림 자동화 5분 만에 세팅하는 방법",
      metaDescription: "슬랙 알림 자동화를 설정하는 순서를 단계별로 설명합니다.",
      bodyMd: "## 준비하기\n\n슬랙 앱을 먼저 연결합니다.\n\n## 연결 확인하기\n\n테스트 메시지를 보냅니다.",
    }), { rewrite: async ({ content }) => ({ ...content, title: "슬랙 알림 자동화 세팅하는 방법" }) });

    assert.equal(result.content.title.includes("5분"), false);
    assert.equal(result.content.title.includes("환경과 절차에 따라"), false);
    assert.equal(result.content.title, "슬랙 알림 자동화 세팅하는 방법");
  });

  it("keeps the original title when removal would leave it too short", async () => {
    const title = "30분 정리";
    const result = await runContentRepair(input({
      title,
      metaDescription: "정리 순서를 단계별로 설명합니다.",
      bodyMd: "## 준비하기\n\n먼저 목록을 확인합니다.\n\n## 확인하기\n\n결과를 확인합니다.",
    }), { rewrite: async ({ content }) => content });
    assert.equal(result.content.title, title);
  });

  describe("tidyTitle", () => {
    it("collapses whitespace and trims dangling punctuation", () => {
      assert.equal(tidyTitle("슬랙 알림 자동화  세팅하는 방법 : "), "슬랙 알림 자동화 세팅하는 방법");
      assert.equal(tidyTitle("— 노션 API 연동 오류 해결하기"), "노션 API 연동 오류 해결하기");
      assert.equal(tidyTitle("노션 API: , 오류 해결하기"), "노션 API: 오류 해결하기");
    });

    it("returns an empty string when the result is too short to be a title", () => {
      assert.equal(tidyTitle("정리"), "");
      assert.equal(tidyTitle(" : "), "");
    });
  });

  it("changes only unsupported samples and preserves evidence-backed values of the same type", async () => {
    const evidence: ContentEvidenceBundle = {
      ...emptyEvidence,
      entries: [{
        id: "supported-time", type: "OFFICIAL_SOURCE", source: "official",
        sourceUrl: "https://example.test/time", fact: "공식 대기 시간 20초 안에 완료",
        excerpt: "20초 안에 완료", retrievedAt: "2026-07-12",
      }],
    };
    const result = await runContentRepair({
      content: {
        title: "처리 시간 안내",
        metaDescription: "처리 시간 조건을 설명합니다.",
        bodyMd: "공식 절차는 20초 안에 완료됩니다. 전체 설정은 30분 안에 끝납니다.",
      },
      evidenceBundle: evidence,
    }, { rewrite: async ({ content }) => ({ ...content, bodyMd: "공식 절차는 20초 안에 완료됩니다. 전체 설정 시간은 환경에 따라 달라집니다." }) });
    assert.equal(result.content.bodyMd.includes("20초 안에"), true);
    assert.equal(result.content.bodyMd.includes("30분 안에"), false);
  });

  it("never mechanically replaces Korean particles or text inside Markdown", async () => {
    const content = {
      title: "도구 사용 조건",
      metaDescription: "대부분의 사용 조건을 설명합니다.",
      bodyMd: "대부분의 환경에서 사용합니다.\n\n## 대부분의 설정\n\n[대부분의 문서](https://example.test/대부분)\n\n`대부분`\n\n~~~text\n대부분의 값\n~~~\n\n| 조건 | 값 |\n|---|---|\n| 대부분 | 유지 |",
    };
    const finding = { code: "unsupported_generalization", level: "warn" as const, area: "evidence" as const, detail: "generalization", sample: "대부분" };
    assert.deepEqual(applyDeterministicTargetedRepairs(content, [finding]).content, content);
    let calls = 0;
    const result = await runContentRepair(input(content), {
      rewrite: async ({ content: original }) => {
        calls++;
        assert.equal(original.bodyMd.includes("일부 환경에서는의"), false);
        return original;
      },
    });
    assert.equal(calls, 2);
    assert.deepEqual(result.content, content);
    assert.equal(result.changed, false);
  });

  it("repairs Korean generalization in sentence context without an additional verification call", async () => {
    const content = { title: "도구 실행 조건", metaDescription: "도구 실행 조건을 설명합니다.", bodyMd: "대부분의 환경에서 실행됩니다. 설정을 확인하세요." };
    let calls = 0;
    const result = await runContentRepair(input(content), {
      rewrite: async ({ content: original, findings }) => {
        calls++;
        assert.deepEqual(original, content);
        assert.ok(findings.some((finding) => finding.code === "unsupported_generalization"));
        return { ...original, bodyMd: "실행 가능한 환경인지 설정을 확인하세요." };
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.content.bodyMd, "실행 가능한 환경인지 설정을 확인하세요.");
    assert.equal(result.changed, true);
    assert.equal(result.audit.findings.some((finding) => finding.code === "unsupported_generalization"), false);
  });

  it("rejects a repair that erases the title or body", async () => {
    const content = { title: "도구 실행 조건", metaDescription: "", bodyMd: "무조건 실행됩니다." };
    const result = await runContentRepair(input(content), { rewrite: async () => ({ ...content, title: "", bodyMd: "" }) });
    assert.deepEqual(result.content, content);
    assert.ok(result.attempts.every((attempt) => attempt.result === "guard_rejected"));
  });

  it("does not protect product claims using SYSTEM_CONTEXT or numeric substrings", () => {
    const before = { title: "도구 요금", metaDescription: "", bodyMd: "요금은 20달러입니다." };
    const after = { ...before, bodyMd: "공식 요금을 확인하세요." };
    for (const [type, fact] of [["SYSTEM_CONTEXT", "요금 20달러"], ["OFFICIAL_SOURCE", "요금 120달러"]] as const) {
      const bundle: ContentEvidenceBundle = { ...emptyEvidence, entries: [{ id: "test", type, fact, source: "test", sourceUrl: null, retrievedAt: emptyEvidence.collectedAt }] };
      assert.deepEqual(repairPreservationViolations(before, after, bundle), []);
    }
  });
});
