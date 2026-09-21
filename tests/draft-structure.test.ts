import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeDraftStructure } from "../src/lib/draft-structure";

describe("draft-structure", () => {
  it("keeps already compact H2 structure unchanged", () => {
    const body = [
      "## 한눈에 보기",
      "본문",
      "## 설치 전 확인",
      "본문",
      "## 마무리",
      "본문",
    ].join("\n");

    const result = normalizeDraftStructure(body);

    assert.equal(result.changed, false);
    assert.equal(result.afterH2, 3);
  });

  it("preserves peer method headings regardless of section count", () => {
    const body = [
      "## 권한 오류가 왜 생기는지부터",
      "본문",
      "## 방법 1 — nvm 사용",
      "본문",
      "## 방법 2 — npm 글로벌 폴더 변경",
      "본문",
      "## 방법 3 — WSL 사용",
      "본문",
      "## 방법 4 — 소유권 변경",
      "본문",
      "## 방법 5 — 공식 인스톨러",
      "본문",
      "## 자주 막히는 부분",
      "본문",
      "## 마무리",
      "본문",
    ].join("\n");

    const result = normalizeDraftStructure(body);

    assert.equal(result.changed, false);
    assert.equal(result.beforeH2, 8);
    assert.equal(result.afterH2, 8);
    assert.equal(result.bodyMd, body);
    assert.ok(result.bodyMd.includes("## 마무리"));
  });

  it("preserves an answer-first summary blockquote", () => {
    const body = [
      "> Claude Code 오류를 빠르게 해결하는 요약입니다.",
      "",
      "Claude Code command not found는 PATH 문제에서 자주 생깁니다.",
      "",
      "## 먼저 확인할 것",
      "본문",
    ].join("\n");

    const result = normalizeDraftStructure(body);

    assert.equal(result.changed, false);
    assert.equal(result.removedLeadingSummary, false);
    assert.equal(result.bodyMd, body);
  });

  it("preserves all headings instead of imposing an appearance quota", () => {
    const body = [
      "## 첫 섹션",
      "## 둘째 섹션",
      "## 셋째 섹션",
      "## 넷째 섹션",
      "## 다섯째 섹션",
      "## 여섯째 섹션",
      "## 일곱째 섹션",
      "## 마무리",
    ].join("\n");

    const result = normalizeDraftStructure(body);

    assert.equal(result.afterH2, 8);
    assert.ok(result.bodyMd.startsWith("## 첫 섹션"));
    assert.ok(result.bodyMd.includes("## 마무리"));
  });

  it("does not delete the line after a quote or alter heading examples in code", () => {
    const body = "> 핵심 답\n바로 이어지는 설명\n\n~~~md\n## 예시\n~~~\n\n## 실제 섹션";
    const result = normalizeDraftStructure(body);
    assert.equal(result.bodyMd, body);
    assert.equal(result.afterH2, 1);
  });
});
