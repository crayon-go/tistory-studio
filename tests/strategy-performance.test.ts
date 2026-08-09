import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  deriveStrategyPerformanceWeights,
  summarizeStrategyPerformance,
} from "../src/lib/strategy-performance";

describe("strategy-performance", () => {
  it("aggregates GSC metrics by opportunity type, signal, and competition", () => {
    const summary = summarizeStrategyPerformance(
      [
        {
          url: "https://example.tistory.com/1",
          title: "A",
          opportunityType: "gsc_expand",
          opportunityScore: 90,
          opportunitySignals: JSON.stringify(["gsc", "serp:easy"]),
          competitionDifficulty: "easy",
        },
        {
          url: "https://example.tistory.com/2/",
          title: "B",
          opportunityType: "comparison_money",
          opportunityScore: 70,
          opportunitySignals: JSON.stringify(["derived:longtail", "serp:hard"]),
          competitionDifficulty: "hard",
        },
      ],
      [
        { url: "https://example.tistory.com/1/", clicks: 10, impressions: 100, ctr: 0.1, position: 3 },
        { url: "https://example.tistory.com/2", clicks: 1, impressions: 50, ctr: 0.02, position: 20 },
      ]
    );

    assert.equal(summary.totalPosts, 2);
    assert.equal(summary.matchedPosts, 2);
    assert.equal(summary.totals.clicks, 11);
    assert.equal(summary.byType.find((row) => row.key === "gsc_expand")?.clicks, 10);
    assert.equal(summary.bySignal.find((row) => row.key === "serp:easy")?.impressions, 100);
    assert.equal(summary.byCompetition.find((row) => row.key === "hard")?.clicks, 1);
  });

  it("derives recommendation weights from CTR outperformance", () => {
    const summary = summarizeStrategyPerformance(
      [
        {
          url: "https://example.tistory.com/1",
          title: "A",
          opportunityType: "gsc_expand",
          opportunityScore: 90,
          opportunitySignals: JSON.stringify(["gsc", "serp:easy"]),
          competitionDifficulty: "easy",
        },
        {
          url: "https://example.tistory.com/2",
          title: "B",
          opportunityType: "gsc_expand",
          opportunityScore: 80,
          opportunitySignals: JSON.stringify(["gsc"]),
          competitionDifficulty: "easy",
        },
        {
          url: "https://example.tistory.com/3",
          title: "C",
          opportunityType: "comparison_money",
          opportunityScore: 60,
          opportunitySignals: JSON.stringify(["derived:longtail", "serp:hard"]),
          competitionDifficulty: "hard",
        },
      ],
      [
        { url: "https://example.tistory.com/1", clicks: 20, impressions: 100, ctr: 0.2, position: 3 },
        { url: "https://example.tistory.com/2", clicks: 10, impressions: 100, ctr: 0.1, position: 4 },
        { url: "https://example.tistory.com/3", clicks: 1, impressions: 100, ctr: 0.01, position: 18 },
      ]
    );

    const weights = deriveStrategyPerformanceWeights(summary, {
      minPosts: 1,
      minImpressions: 50,
      minEligiblePosts: 1,
      minEligibleImpressions: 50,
      minAttributionCoverage: 0,
    });

    assert.ok((weights.type.gsc_expand ?? 0) > 0);
    assert.ok((weights.type.comparison_money ?? 0) < 0);
    assert.ok(weights.reasons.length > 0);
  });

  it("suppresses learned weights until metadata coverage is sufficient", () => {
    const summary = summarizeStrategyPerformance(
      [{
        url: "https://example.tistory.com/1",
        title: "A",
        opportunityType: "gsc_expand",
        opportunityScore: 80,
        opportunitySignals: JSON.stringify(["gsc"]),
        competitionDifficulty: "easy",
      }],
      [{ url: "https://example.tistory.com/1", clicks: 5, impressions: 100, ctr: 0.05, position: 5 }]
    );
    const weights = deriveStrategyPerformanceWeights(summary);
    assert.equal(weights.eligible, false);
    assert.match(weights.suppressionReason ?? "", /보류/);
    assert.deepEqual(weights.type, {});
  });
});
