import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { computeSchedule, type ReadyItem } from "../src/lib/publish-schedule";

const item: ReadyItem = {
  draftId: 1,
  topicId: 10,
  title: "Claude Code 설치 방법",
  keyword: "Claude Code",
  difficulty: 1,
  category: "AI & LLM/Claude · Anthropic",
};

describe("publish-schedule", () => {
  const originalRandom = Math.random;

  afterEach(() => {
    Math.random = originalRandom;
  });

  it("starts scheduling from tomorrow", () => {
    Math.random = () => 0;

    const [assignment] = computeSchedule([item], 3, [], new Date(2026, 0, 1, 12));

    assert.equal(assignment.dayOffset, 0);
    assert.equal(assignment.scheduledAt.getFullYear(), 2026);
    assert.equal(assignment.scheduledAt.getMonth(), 0);
    assert.equal(assignment.scheduledAt.getDate(), 2);
    assert.equal(assignment.scheduledAt.getHours(), 7);
  });

  it("skips slots already occupied by scheduled posts", () => {
    Math.random = () => 0;

    const [assignment] = computeSchedule(
      [item],
      2,
      [new Date(2026, 0, 2, 7, 30)],
      new Date(2026, 0, 1, 12)
    );

    assert.equal(assignment.dayOffset, 0);
    assert.equal(assignment.slot, 1);
    assert.equal(assignment.scheduledAt.getHours(), 14);
  });

  it("spreads categories when possible", () => {
    Math.random = () => 0;

    const assignments = computeSchedule(
      [
        { ...item, draftId: 1, topicId: 1, category: "A" },
        { ...item, draftId: 2, topicId: 2, category: "A" },
        { ...item, draftId: 3, topicId: 3, category: "B" },
      ],
      3,
      [],
      new Date(2026, 0, 1, 12)
    );

    assert.deepEqual(assignments.map((assignment) => assignment.category), ["A", "B", "A"]);
  });

  it("counts posts rather than occupied slots toward the daily limit", () => {
    Math.random = () => 0;
    const assignments = computeSchedule(
      [item, { ...item, draftId: 2, topicId: 11 }], 3,
      [new Date(2026, 0, 2, 7, 10), new Date(2026, 0, 2, 7, 20)],
      new Date(2026, 0, 1, 12)
    );
    assert.deepEqual(assignments.map((entry) => entry.dayOffset), [0, 1]);
  });

  it("skips full days even when all existing posts occupy one slot", () => {
    const [assignment] = computeSchedule([item], 2,
      [new Date(2026, 0, 2, 6), new Date(2026, 0, 2, 6)], new Date(2026, 0, 1, 12));
    assert.equal(assignment.dayOffset, 1);
  });

  it("keeps fractional slot boundaries in their own slots", () => {
    Math.random = () => 0;
    const items = Array.from({ length: 11 }, (_, i) => ({ ...item, draftId: i + 1, topicId: i + 1 }));
    const assignments = computeSchedule(items, 11, [], new Date(2026, 0, 1));
    for (const assignment of assignments) {
      const minute = assignment.scheduledAt.getHours() * 60 + assignment.scheduledAt.getMinutes();
      assert.equal(Math.floor((minute - 420) / (840 / 11)), assignment.slot);
    }
  });

  it("skips weekends when requested", () => {
    Math.random = () => 0;

    const [assignment] = computeSchedule([item], 3, [], new Date(2026, 0, 2, 12), {
      excludeWeekends: true,
    });

    assert.equal(assignment.scheduledAt.getFullYear(), 2026);
    assert.equal(assignment.scheduledAt.getMonth(), 0);
    assert.equal(assignment.scheduledAt.getDate(), 5);
    assert.equal(assignment.scheduledAt.getDay(), 1);
  });
});
