import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { summarizeExperiments } from "../src/lib/experiment-log";

describe("experiment-log", () => {
  it("summarizes experiments by opportunity type", () => {
    const summary = summarizeExperiments([
      {
        topic_id: 1,
        status: "published",
        opportunity_type: "longtail_problem",
        opportunity_score: 80,
        opportunity_signals: "[]",
        competition_difficulty: "easy",
        thumbnail_concept: "problem_fix",
        body_len: 4000,
        h2_count: 5,
        tag_count: 5,
        clicks_7d: 10,
        impressions_7d: 100,
        ctr_7d: 0.1,
        clicks_21d: null,
        impressions_21d: null,
        ctr_21d: null,
        clicks_60d: null,
        impressions_60d: null,
        ctr_60d: null,
      },
      {
        topic_id: 2,
        status: "published",
        opportunity_type: "longtail_problem",
        opportunity_score: 60,
        opportunity_signals: "[]",
        competition_difficulty: "medium",
        thumbnail_concept: "problem_fix",
        body_len: 6000,
        h2_count: 6,
        tag_count: 4,
        clicks_7d: 0,
        impressions_7d: 50,
        ctr_7d: 0,
        clicks_21d: null,
        impressions_21d: null,
        ctr_21d: null,
        clicks_60d: null,
        impressions_60d: null,
        ctr_60d: null,
      },
    ]);

    assert.equal(summary[0].key, "longtail_problem");
    assert.equal(summary[0].count, 2);
    assert.equal(summary[0].clicks, 10);
    assert.equal(summary[0].impressions, 150);
    assert.equal(Math.round(summary[0].avgBodyLen), 5000);
  });
});
