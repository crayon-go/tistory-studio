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
