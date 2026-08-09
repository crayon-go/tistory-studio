import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyPost,
  sortByActionPriority,
  summarize,
  MIN_AGE_DAYS,
  type AuditInput,
} from "../src/lib/content-audit";

function input(over: Partial<AuditInput>): AuditInput {
  return {
    url: "https://example.tistory.com/1",
    title: "글",
    impressions: 100,
    clicks: 5,
    ctr: 0.05,
    position: 8,
    ageDays: 90,
    ...over,
  };
}

describe("classifyPost", () => {
  it("too_new when younger than MIN_AGE_DAYS", () => {
    const r = classifyPost(input({ ageDays: 10, impressions: 0 }));
    assert.equal(r.verdict, "too_new");
  });

  it("does not flag too_new when age is unknown (null)", () => {
    const r = classifyPost(input({ ageDays: null, impressions: 2 }));
    assert.equal(r.verdict, "prune"); // age 모르면 노출 기준으로 판정
  });

  it("prune when impressions ~ 0 and old enough", () => {
    const r = classifyPost(input({ impressions: 3, ageDays: 90 }));
    assert.equal(r.verdict, "prune");
    assert.match(r.recommendation, /통합|삭제|재작성/);
  });

  it("watch when impressions are weak", () => {
    const r = classifyPost(input({ impressions: 30 }));
    assert.equal(r.verdict, "watch");
  });

  it("improve when impressions ok but CTR very low", () => {
    const r = classifyPost(input({ impressions: 300, clicks: 1, ctr: 0.003, position: 6 }));
    assert.equal(r.verdict, "improve");
    assert.match(r.reason, /CTR/);
  });

  it("improve when ranking is beyond page 2", () => {
    const r = classifyPost(input({ impressions: 200, ctr: 0.02, position: 25 }));
    assert.equal(r.verdict, "improve");
    assert.match(r.reason, /순위/);
  });

  it("healthy when impressions and CTR are fine", () => {
    const r = classifyPost(input({ impressions: 500, ctr: 0.05, position: 5 }));
    assert.equal(r.verdict, "healthy");
  });

  it("MIN_AGE_DAYS is 21", () => {
    assert.equal(MIN_AGE_DAYS, 21);
  });
});

describe("sortByActionPriority", () => {
  it("orders prune/improve/watch ahead of healthy/too_new", () => {
    const rows = [
      classifyPost(input({ url: "/h", impressions: 500, ctr: 0.05 })),
      classifyPost(input({ url: "/p", impressions: 2 })),
      classifyPost(input({ url: "/i", impressions: 300, ctr: 0.002, position: 6 })),
    ];
    const sorted = sortByActionPriority(rows);
    assert.equal(sorted[0].verdict, "prune");
    assert.equal(sorted[1].verdict, "improve");
    assert.equal(sorted[2].verdict, "healthy");
  });
});

describe("summarize", () => {
  it("counts verdicts", () => {
    const rows = [
      classifyPost(input({ impressions: 2 })),
      classifyPost(input({ impressions: 2 })),
      classifyPost(input({ impressions: 500, ctr: 0.05 })),
    ];
    const s = summarize(rows);
    assert.equal(s.prune, 2);
    assert.equal(s.healthy, 1);
    assert.equal(s.total, 3);
  });
});
