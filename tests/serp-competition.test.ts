import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { estimateSerpCompetition, serpCacheKey } from "../src/lib/serp-competition";

describe("serp-competition", () => {
  it("scores official-heavy SERPs as hard", () => {
    const result = estimateSerpCompetition("Claude API 가격", [
      { title: "Pricing - Anthropic", link: "https://docs.anthropic.com/pricing" },
      { title: "가격 책정 - Claude Platform Docs", link: "https://platform.claude.com/docs/ko/about-claude/pricing" },
      { title: "Claude API 가격", link: "https://www.anthropic.com/api" },
      { title: "Claude API 및 콘솔", link: "https://support.claude.com/ko/collections/api" },
    ]);

    assert.equal(result.difficulty, "hard");
    assert.ok(result.score < 42);
  });

  it("scores blog/community SERPs as easier to enter", () => {
    const result = estimateSerpCompetition("VS Code tab 안됨", [
      { title: "VS Code tab 안됨 해결", link: "https://blog.naver.com/a" },
      { title: "vscode tab not working", link: "https://stackoverflow.com/questions/1" },
      { title: "2022년에 정리한 VS Code 탭 문제", link: "https://example.com/old" },
    ]);

    assert.equal(result.difficulty, "easy");
    assert.ok(result.score >= 68);
    assert.ok(result.reason.includes("블로그/커뮤니티"));
  });

  it("builds stable cache keys", () => {
    assert.equal(
      serpCacheKey(" Claude API 가격 ", 5),
      serpCacheKey("claude api 가격", 5)
    );
    assert.notEqual(serpCacheKey("Claude API 가격", 5), serpCacheKey("Claude API 가격", 10));
  });
});
