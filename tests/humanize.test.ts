import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  humanizePreservationViolations,
  parseHumanizeSelfCheck,
} from "../src/lib/humanize";

describe("humanize deterministic guards", () => {
  it("parses only an exact true self-check", () => {
    assert.deepEqual(
      parseHumanizeSelfCheck("<pass>true</pass><notes>통과</notes>"),
      { pass: true, notes: "통과" }
    );
    assert.equal(parseHumanizeSelfCheck("<pass>not true</pass><notes>실패</notes>").pass, false);
    assert.equal(parseHumanizeSelfCheck("<notes>태그 누락</notes>").pass, false);
  });

  it("allows prose-only changes while preserving protected structures", () => {
    const before = [
      "## 설치",
      "원래 문장입니다.",
      "",
      "| 항목 | 값 |",
      "|---|---|",
      "| 가격 | 20달러 |",
      "",
      "[공식 문서](https://example.test/docs)",
      "",
      "```bash",
      "npm install tool@2.1.0",
      "```",
    ].join("\n");
    const after = before.replace("원래 문장입니다.", "문장을 자연스럽게 다듬었습니다.");
    assert.deepEqual(humanizePreservationViolations(before, after), []);
  });

  it("detects numbers, links, headings, code fences, and table mutations", () => {
    const before = "## 설치\n\n가격은 20달러입니다.\n\n| 값 | 20 |\n|---|---|\n\n[문서](https://a.test)\n\n```bash\nnode 20\n```";
    const variants = [
      before.replace("20달러", "25달러"),
      before.replace("https://a.test", "https://b.test"),
      before.replace("## 설치", "## 실행"),
      before.replace("node 20", "node 22"),
      before.replace("| 값 | 20 |", "| 값 | 25 |"),
    ];
    for (const variant of variants) {
      assert.ok(humanizePreservationViolations(before, variant).length > 0);
    }
  });
});
