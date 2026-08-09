import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildPrompt,
  chooseThumbnailConcept,
  summarizeBodyForThumbnail,
} from "../src/lib/thumbnails";

describe("thumbnails", () => {
  it("chooses a problem-fix concept for error topics", () => {
    assert.equal(
      chooseThumbnailConcept({
        title: "Claude Code command not found 해결",
        keyword: "claude code 오류",
        category: "AI & LLM/Claude · Anthropic",
      }),
      "problem_fix"
    );
  });

  it("chooses cost and comparison concepts", () => {
    assert.equal(
      chooseThumbnailConcept({ title: "Claude API 가격 정리", keyword: "Claude API 가격", category: "AI" }),
      "cost"
    );
    assert.equal(
      chooseThumbnailConcept({ title: "Cursor vs Copilot 비교", keyword: "Cursor Copilot 차이", category: "AI" }),
      "comparison"
    );
  });

  it("summarizes body without code blocks and tables", () => {
    const summary = summarizeBodyForThumbnail([
      "## 제목",
      "본문 설명입니다.",
      "```bash",
      "npm install secret-package",
      "```",
      "| A | B |",
      "|---|---|",
      "- [ ] 체크",
    ].join("\n"));

    assert.ok(summary.includes("본문 설명입니다"));
    assert.ok(!summary.includes("npm install"));
    assert.ok(!summary.includes("|"));
  });

  it("builds a CTR-oriented prompt without dumping the full body", () => {
    const longBody = "본문 ".repeat(1000);
    const prompt = buildPrompt({
      title: "VS Code tab 안됨 해결",
      keyword: "vscode tab 안됨",
      category: "개발 & 기술/개발 환경",
      bodyFull: longBody,
    });

    assert.ok(prompt.includes("검색 결과/티스토리 카드"));
    assert.ok(prompt.includes("문제 해결형"));
    assert.ok(prompt.includes("텍스트를 전혀 생성하지 마세요"));
    assert.ok(prompt.includes("숫자·가격·날짜·코드"));
    assert.ok(prompt.includes("검증된 시각 브리프"));
    assert.ok(prompt.length < longBody.length);
  });
});
