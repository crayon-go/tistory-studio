import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { contentQualityChecks } from "../src/lib/content-quality";
import { CONTENT_POLICY_VERSION } from "../src/lib/content-policy";

describe("content-quality", () => {
  it("rechecks persisted critical errors even when the stored quality state says PASSED", () => {
    const input = {
      title: "Alpha 안내", body_md: "Alpha 안내", tags: "", meta_description: "Alpha 안내", keyword: null,
      content_policy_version: CONTENT_POLICY_VERSION, quality_state: "PASSED",
      evidence_bundle: JSON.stringify({ policyVersion: CONTENT_POLICY_VERSION, collectedAt: "2026-07-12", entries: [] }),
    };
    const critical = "https://example.test/docs missing critical selector: /required exception/";
    for (const collection_errors of [critical, JSON.stringify([critical])]) {
      const checks = contentQualityChecks({ ...input, collection_errors });
      assert.ok(checks.some((check) => check.area === "evidence" && check.level === "block" && check.detail.includes(critical)));
    }
    const optional = "https://example.test/docs HTTP 503";
    const checks = contentQualityChecks({ ...input, collection_errors: JSON.stringify([optional]) });
    assert.equal(checks.some((check) => check.area === "evidence" && check.level === "block"), false);
    assert.ok(checks.some((check) => check.label === "근거 수집" && check.level === "warn"));
  });

  it("blocks a leading TL;DR blockquote", () => {
    const checks = contentQualityChecks({
      title: "Claude Code 설치 오류 해결법",
      body_md: "> 요약입니다.\n\n본문입니다.\n\n## 첫 섹션",
      tags: "ClaudeCode,npm오류,AI도구,Anthropic",
      meta_description: "Claude Code 설치 오류 해결법입니다.",
      keyword: "Claude Code",
    });

    assert.equal(checks.some((check) => check.label === "리드 문단" && check.level === "block"), true);
  });

  it("passes a structured long-form draft", () => {
    const body = [
      "Claude Code command not found는 PATH 설정에서 자주 생깁니다. 이 글은 맥과 윈도우에서 먼저 확인할 순서와 안전한 해결법을 정리합니다.",
      "",
      "## 먼저 확인할 것",
      "본문 ".repeat(800),
      "",
      "| 항목 | 설명 |",
      "|---|---|",
      "| PATH | 명령 위치 |",
      "",
      "## 맥에서 해결",
      "```bash\nnode -v\n```",
      "",
      "## 윈도우에서 해결",
      "- [ ] 터미널 재시작",
      "",
      "## 마무리",
      "본문",
      "",
      "## 함께 보면 좋은 글",
      "- [Claude Code 설치 가이드](https://example.com)",
    ].join("\n");
    const checks = contentQualityChecks({
      title: "Claude Code command not found 해결법",
      body_md: body,
      tags: "ClaudeCode,npm오류,AI도구,Anthropic",
      meta_description: "Claude Code command not found 해결법입니다.",
      keyword: "Claude Code command not found",
    });

    assert.equal(checks.filter((check) => check.level === "block").length, 0);
    assert.equal(checks.some((check) => check.label === "내부 링크" && check.level === "ok"), true);
  });

  const baseBody = [
    "Claude Code 오류는 PATH 설정에서 자주 생깁니다. 확인 순서를 정리합니다.",
    "",
    "## 먼저 확인할 것",
    "본문 ".repeat(500),
    "",
    "| 항목 | 설명 |",
    "|---|---|",
    "| PATH | 명령 위치 |",
    "",
    "## 해결 단계",
    "```bash\nnode -v\n```",
  ].join("\n");
  const base = {
    title: "Claude Code 오류 해결법",
    body_md: baseBody,
    tags: "ClaudeCode,npm오류,AI도구,Anthropic",
    meta_description: "Claude Code 오류 해결법입니다.",
    keyword: "Claude Code",
  };

  it("blocks when keyword is missing from both title and lead", () => {
    const checks = contentQualityChecks({
      ...base,
      title: "터미널 문제 해결 가이드",
      body_md: baseBody.replace(/Claude Code/g, "명령어"),
      keyword: "Claude Code",
    });
    assert.equal(checks.some((c) => c.label === "제목 키워드" && c.level === "block"), true);
  });

  it("warns (not blocks) when keyword is only in the lead", () => {
    const checks = contentQualityChecks({ ...base, title: "터미널 문제 해결 가이드" });
    const check = checks.find((c) => c.label === "제목 키워드");
    assert.equal(check?.level, "warn");
  });

  it("blocks zero visual elements and 7+ tags", () => {
    const noVisual = contentQualityChecks({
      ...base,
      body_md: "Claude Code 오류 설명.\n\n## 섹션\n" + "본문 ".repeat(500),
    });
    assert.equal(noVisual.some((c) => c.label === "시각 요소" && c.level === "block"), true);

    const tooManyTags = contentQualityChecks({
      ...base,
      tags: "a,b,c,d,e,f,g",
    });
    assert.equal(tooManyTags.some((c) => c.label === "태그 품질" && c.level === "block"), true);
  });

  it("flags AI signature phrases — warn at 3+, block at 6+", () => {
    const three = contentQualityChecks({
      ...base,
      body_md: baseBody + "\n\n결론적으로 좋습니다. 정리하자면 이렇습니다. 아래와 같습니다.",
    });
    assert.equal(three.find((c) => c.label === "AI 시그니처 표현")?.level, "warn");

    const six = contentQualityChecks({
      ...base,
      body_md:
        baseBody +
        "\n\n결론적으로 정리하자면 아래와 같습니다. 다음과 같이 하는 것인 것입니다. 어렵지 않습니다. 이 단계에서는 됩니다.",
    });
    assert.equal(six.find((c) => c.label === "AI 시그니처 표현")?.level, "block");
  });

  it("warns on long paragraphs and wide diagrams", () => {
    const longPara = contentQualityChecks({
      ...base,
      body_md: baseBody + "\n\n" + "이 문단은 모바일에서 너무 깁니다. ".repeat(20),
    });
    assert.equal(longPara.find((c) => c.label === "문단 길이")?.level, "warn");

    const wideDiagram = contentQualityChecks({
      ...base,
      body_md: baseBody + "\n\n```\n" + "A → B → C → D → E → F → G → H → I → J → K → L\n" + "```",
    });
    assert.equal(wideDiagram.find((c) => c.label === "다이어그램 폭")?.level, "warn");
  });
});
