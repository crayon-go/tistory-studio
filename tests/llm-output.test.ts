import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pickXmlTag } from "../src/lib/llm-output";

describe("llm-output", () => {
  it("extracts a plain XML tag", () => {
    assert.equal(pickXmlTag("<title>테스트 제목</title>", "title"), "테스트 제목");
  });

  it("extracts tags wrapped in an XML code fence", () => {
    const text = ["```xml", "<title>코드펜스 제목</title>", "```"].join("\n");

    assert.equal(pickXmlTag(text, "title"), "코드펜스 제목");
  });

  it("accepts tag attributes and different casing", () => {
    assert.equal(pickXmlTag('<Title lang="ko">속성 제목</Title>', "title"), "속성 제목");
  });

  it("returns an empty string when the tag is absent", () => {
    assert.equal(pickXmlTag("<body>본문</body>", "title"), "");
  });
});
