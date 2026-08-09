import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyPublishFailure, publishFailureGuide, publishFailureGuides } from "../src/lib/publish-failure";

describe("publish-failure", () => {
  it("classifies session failures", () => {
    assert.equal(classifyPublishFailure("티스토리 세션이 만료되었습니다"), "session");
  });

  it("classifies selector failures", () => {
    assert.equal(classifyPublishFailure("셀렉터 확인 필요: button.foo"), "selector");
  });

  it("classifies schedule failures", () => {
    assert.equal(classifyPublishFailure("예약 날짜 캘린더 선택 실패"), "schedule");
  });

  it("classifies image failures", () => {
    assert.equal(classifyPublishFailure("파일 선택창(filechooser)이 뜨지 않음"), "image");
  });

  it("classifies validation failures", () => {
    assert.equal(classifyPublishFailure("품질 block: 대표 이미지 없음"), "validation");
  });

  it("falls back to unknown", () => {
    assert.equal(classifyPublishFailure("알 수 없는 오류"), "unknown");
  });

  it("provides next-action guide for every failure type", () => {
    const guides = publishFailureGuides();
    assert.equal(guides.some((guide) => guide.type === "session" && guide.nextAction.includes("tistory:login")), true);
    assert.equal(guides.some((guide) => guide.type === "selector" && guide.nextAction.includes("tistory:inspect")), true);
    assert.equal(publishFailureGuide("not-real").type, "unknown");
  });
});
