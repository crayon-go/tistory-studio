import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  evaluateRewriteEffect,
  isMeasurementDue,
  computeMeasureDueAt,
  MEASURE_DELAY_DAYS,
  type RewriteEffectRow,
} from "../src/lib/rewrite-effect";

const NOW = "2026-06-20T00:00:00.000Z";

function row(over: Partial<RewriteEffectRow>): RewriteEffectRow {
  return {
    baselineCtr: 0.01,
    baselineImpressions: 100,
    measuredCtr: null,
    measuredImpressions: 0,
    measuredAt: null,
    measureDueAt: null,
    ...over,
  };
}

describe("computeMeasureDueAt", () => {
  it("adds the default delay of 21 days", () => {
    assert.equal(computeMeasureDueAt("2026-06-01T00:00:00.000Z"), "2026-06-22T00:00:00.000Z");
  });
  it("uses MEASURE_DELAY_DAYS constant", () => {
    assert.equal(MEASURE_DELAY_DAYS, 21);
  });
});

describe("isMeasurementDue", () => {
  it("false when no due date", () => {
    assert.equal(isMeasurementDue(null, null, NOW), false);
  });
  it("false when due is in the future", () => {
    assert.equal(isMeasurementDue("2026-07-01T00:00:00.000Z", null, NOW), false);
  });
  it("true when due has passed and not yet measured", () => {
    assert.equal(isMeasurementDue("2026-06-10T00:00:00.000Z", null, NOW), true);
  });
  it("false when already measured", () => {
    assert.equal(isMeasurementDue("2026-06-10T00:00:00.000Z", "2026-06-11T00:00:00.000Z", NOW), false);
  });
});

describe("evaluateRewriteEffect", () => {
  it("pending with scheduled date when not measured and due in future", () => {
    const r = evaluateRewriteEffect(row({ measureDueAt: "2026-07-01T00:00:00.000Z" }), NOW);
    assert.equal(r.verdict, "pending");
    assert.match(r.label, /측정 예정/);
  });

  it("improved when CTR rose meaningfully", () => {
    const r = evaluateRewriteEffect(
      row({ baselineCtr: 0.01, measuredCtr: 0.03, measuredImpressions: 200, measuredAt: NOW }),
      NOW
    );
    assert.equal(r.verdict, "improved");
    assert.equal(r.deltaPoints, 2);
  });

  it("declined when CTR dropped", () => {
    const r = evaluateRewriteEffect(
      row({ baselineCtr: 0.04, measuredCtr: 0.02, measuredImpressions: 200, measuredAt: NOW }),
      NOW
    );
    assert.equal(r.verdict, "declined");
    assert.equal(r.deltaPoints, -2);
  });

  it("flat when change is within noise threshold", () => {
    const r = evaluateRewriteEffect(
      row({ baselineCtr: 0.02, measuredCtr: 0.0202, measuredImpressions: 200, measuredAt: NOW }),
      NOW
    );
    assert.equal(r.verdict, "flat");
  });

  it("insufficient when impressions too low to judge", () => {
    const r = evaluateRewriteEffect(
      row({ baselineImpressions: 5, measuredCtr: 0.05, measuredImpressions: 4, measuredAt: NOW }),
      NOW
    );
    assert.equal(r.verdict, "insufficient");
  });
});
