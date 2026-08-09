import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { analyzeTopicSimilarity, filterNewTopicSuggestions } from "../src/lib/topic-dedupe";

describe("topic-dedupe", () => {
  it("skips suggestions with an existing normalized title", () => {
    const result = filterNewTopicSuggestions(
      [{ title: "Claude Code 설치 가이드", keyword: "Claude Code" }],
      [{ title: "Claude-Code 설치 가이드", keyword: null }]
    );

    assert.equal(result.items.length, 0);
    assert.equal(result.skipped, 1);
  });

  it("skips duplicate keywords when the keyword is specific enough", () => {
    const result = filterNewTopicSuggestions(
      [{ title: "다른 제목", keyword: "Claude Code" }],
      [{ title: "기존 제목", keyword: "claude-code" }]
    );

    assert.equal(result.items.length, 0);
    assert.equal(result.skipped, 1);
  });

  it("does not treat short generic keywords as duplicate keys", () => {
    const result = filterNewTopicSuggestions(
      [{ title: "AI 이미지 생성 입문", keyword: "AI" }],
      [{ title: "AI 챗봇 입문", keyword: "AI" }]
    );

    assert.equal(result.items.length, 1);
    assert.equal(result.skipped, 0);
  });

  it("deduplicates repeated suggestions in one response", () => {
    const result = filterNewTopicSuggestions(
      [
        { title: "Gemini 앱 사용법", keyword: "Gemini" },
        { title: "Gemini 앱 사용법", keyword: "Gemini" },
      ],
      []
    );

    assert.equal(result.items.length, 1);
    assert.equal(result.skipped, 1);
  });

  it("warns on cannibalization while preserving a different cluster intent", () => {
    const warning = analyzeTopicSimilarity(
      { title: "Claude Code npm 권한 오류 해결", keyword: "Claude Code npm 권한" },
      { title: "Claude Code permission 오류 해결", keyword: "Claude Code permission" }
    );
    const expansion = analyzeTopicSimilarity(
      { title: "Claude Code 무료 유료 가격 비교", keyword: "Claude Code 가격" },
      { title: "Claude Code 설치 오류 해결", keyword: "Claude Code 설치 오류" }
    );
    assert.equal(warning.duplicate, false);
    assert.ok(warning.warning);
    assert.equal(expansion.duplicate, false);
    assert.equal(expansion.warning, null);
  });
});
