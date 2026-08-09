import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { publishPlanChecks, publishPlanIssues, buildPublishHtml } from "../src/lib/publish-plan";

describe("publish-plan", () => {
  it("reports missing thumbnail and category", () => {
    const issues = publishPlanIssues({
      title: "Claude Code 시작 가이드",
      body_md: "> 요약입니다.\n\n본문".repeat(1000),
      tags: "Claude,AI,개발,가이드",
      meta_description: "Claude Code를 시작하는 독자를 위한 설치와 사용 흐름 안내입니다.",
      keyword: "Claude",
      selected_thumbnail_key: null,
      tistory_category: null,
    });

    assert.equal(issues.includes("대표 이미지 없음"), true);
    assert.equal(issues.includes("티스토리 카테고리 미지정"), true);
  });

  it("returns dry-run checks grouped by operation area", () => {
    const checks = publishPlanChecks({
      title: "Claude Code 시작 가이드",
      body_md: "짧은 본문",
      tags: "Claude,AI",
      meta_description: "짧음",
      keyword: "Claude",
      selected_thumbnail_key: null,
      tistory_category: null,
    });

    assert.equal(checks.some((check) => check.area === "thumbnail" && check.level === "block"), true);
    assert.equal(checks.some((check) => check.area === "category" && check.level === "block"), true);
    assert.equal(checks.some((check) => check.area === "html"), true);
    assert.equal(checks.some((check) => check.area === "tags"), true);
  });

  describe("buildPublishHtml", () => {
    const meta =
      "ChatGPT 로그인 오류는 브라우저 캐시와 계정 상태를 먼저 확인해야 합니다. 이 안내는 로그인 실패 원인을 안전한 순서로 좁히고 각 상황에 맞는 해결 절차를 찾도록 돕습니다.";

    it("inserts meta_description as the first paragraph (search snippet)", () => {
      const html = buildPublishHtml("본문 첫 문단입니다.\n\n## 섹션", meta);

      const metaIdx = html.indexOf(meta.slice(0, 20));
      const bodyIdx = html.indexOf("본문 첫 문단");
      assert.ok(metaIdx >= 0, "meta 문장이 본문에 있어야 함");
      assert.ok(metaIdx < bodyIdx, "meta 문장이 원래 리드보다 앞에 있어야 함");
    });

    it("skips too-short meta and duplicate-leading meta", () => {
      const short = buildPublishHtml("본문입니다.", "짧은 메타");
      assert.equal(short.includes("짧은 메타"), false);

      const dup = buildPublishHtml(`${meta} 그리고 이어지는 본문.`, meta);
      // 본문이 이미 같은 문장으로 시작하면 한 번만 나와야 함
      assert.equal((dup.match(/ChatGPT 로그인 오류는/g) ?? []).length, 1);
    });

    it("strips the leading summary blockquote like the publish path", () => {
      const html = buildPublishHtml("> 선두 요약 인용문\n\n본문입니다.", null);
      assert.equal(html.includes("선두 요약 인용문"), false);
      assert.match(html, /본문입니다\./);
    });
  });
});
