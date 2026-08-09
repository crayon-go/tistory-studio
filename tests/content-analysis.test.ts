import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { splitTags, topicPriority } from "../src/lib/content-analysis";

describe("content-analysis", () => {
  it("trims comma-separated tags", () => {
    assert.deepEqual(splitTags("Claude, AI도구,  , Anthropic "), [
      "Claude",
      "AI도구",
      "Anthropic",
    ]);
  });

  it("uses opportunity score and SERP ease for queued topic priority", () => {
    const base = topicPriority({
      status: "queued",
      difficulty: 1,
      keyword: "AI 뉴스",
      title: "AI 뉴스 정리",
      opportunity_type: null,
      opportunity_score: null,
      opportunity_signals: null,
      competition_difficulty: null,
    });
    const strategic = topicPriority({
      status: "queued",
      difficulty: 1,
      keyword: "vscode tab 안됨",
      title: "VS Code tab 안됨 해결",
      opportunity_type: "gsc_expand",
      opportunity_score: 91,
      opportunity_signals: JSON.stringify(["gsc:query-page", "serp:easy"]),
      competition_difficulty: "easy",
    });

    assert.ok(strategic > base);
  });

  it("keeps review topics ahead of queued strategic candidates", () => {
    const review = topicPriority({
      status: "review",
      difficulty: 2,
      keyword: null,
      title: "검수 대기 글",
      opportunity_type: null,
      opportunity_score: null,
      opportunity_signals: null,
      competition_difficulty: null,
    });
    const queued = topicPriority({
      status: "queued",
      difficulty: 1,
      keyword: "vscode tab 안됨",
      title: "VS Code tab 안됨 해결",
      opportunity_type: "gsc_expand",
      opportunity_score: 100,
      opportunity_signals: JSON.stringify(["gsc:query-page", "serp:easy", "derived:longtail"]),
      competition_difficulty: "easy",
    });

    assert.ok(review > queued);
  });
});
