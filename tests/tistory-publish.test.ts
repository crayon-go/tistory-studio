import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  insertImageAfterSummary,
  insertImagesIntoBody,
  assertRequiredImageMarkup,
  normalizeTopicName,
  normalizeTitle,
  withImageAlt,
  uploadBodyImage,
  TistoryPublishError,
} from "../src/lib/tistory-publish";

// 발행 경로 중 브라우저 없이 검증 가능한 순수 로직.
// (셀렉터·브라우저 흐름은 scripts/tistory-inspect.ts 라이브 검증으로 커버)
describe("tistory-publish pure logic", () => {
  describe("insertImageAfterSummary", () => {
    const placeholder = "[##_Image|kage@abc/def.jpg|CDM|1.3|{}_##]";

    it("inserts image placeholder right after the first paragraph", () => {
      const html = "<p>도입부 요약 문단.</p>\n<h2>첫 소제목</h2>\n<p>본문.</p>";
      const out = insertImageAfterSummary(html, placeholder);

      const firstP = out.indexOf("</p>");
      const img = out.indexOf(placeholder);
      const h2 = out.indexOf("<h2>");
      assert.ok(firstP < img && img < h2, "이미지가 첫 문단과 첫 소제목 사이에 있어야 함");
      // 티스토리는 플레이스홀더가 자체 <p> 블록이어야 발행 시 이미지로 변환
      assert.match(out, /<p>\[##_Image\|/);
    });

    it("prepends the placeholder when no paragraph exists", () => {
      const out = insertImageAfterSummary("<h2>소제목만 있음</h2>", placeholder);
      assert.ok(out.startsWith(`<p>${placeholder}</p>`));
    });

    it("does not duplicate or drop original content", () => {
      const html = "<p>A</p><p>B</p>";
      const out = insertImageAfterSummary(html, placeholder);
      assert.equal((out.match(/<p>A<\/p>/g) ?? []).length, 1);
      assert.equal((out.match(/<p>B<\/p>/g) ?? []).length, 1);
      assert.equal((out.match(/\[##_Image/g) ?? []).length, 1);
    });
  });

  describe("insertImagesIntoBody (대표 1장 + 본문 삽화 분산)", () => {
    const primary = "[##_Image|kage@main.jpg|CDM|1.3|{}_##]";
    const body = ["[##_Image|kage@b1.jpg|CDM|1.3|{}_##]", "[##_Image|kage@b2.jpg|CDM|1.3|{}_##]"];
    const html =
      "<p>도입부.</p>\n<h2>A</h2>\n<p>1</p>\n<h2>B</h2>\n<p>2</p>\n<h2>C</h2>\n<p>3</p>\n<h2>D</h2>\n<p>4</p>";

    it("behaves like the single-image path when no body images exist", () => {
      assert.equal(insertImagesIntoBody(html, primary, []), insertImageAfterSummary(html, primary));
    });

    it("spreads body images across later H2 boundaries", () => {
      const out = insertImagesIntoBody(html, primary, body);
      const positions = [primary, ...body].map((ph) => out.indexOf(ph));
      assert.ok(positions.every((pos) => pos >= 0), "모든 플레이스홀더가 남아 있어야 함");
      // 대표 → 삽화1 → 삽화2 순서가 유지되어야 한다.
      assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
      // 첫 H2 앞에는 대표 이미지만 온다.
      assert.ok(positions[0] < out.indexOf("<h2>A</h2>"));
      assert.ok(positions[1] > out.indexOf("<h2>A</h2>"));
      // 각 삽화는 서로 다른 H2 경계에 있어야 한다 (한곳에 몰리지 않음).
      assert.notEqual(positions[1], positions[2]);
      // 삽화는 H2 바로 앞 = 자체 <p> 블록
      assert.match(out, /<p>\[##_Image\|kage@b1\.jpg[\s\S]*?<h2>/);
    });

    it("drops extra body images when H2 candidates run out", () => {
      const short = "<p>도입부.</p>\n<h2>A</h2>\n<p>1</p>\n<h2>B</h2>\n<p>2</p>";
      const out = insertImagesIntoBody(short, primary, body);
      assert.equal((out.match(/\[##_Image/g) ?? []).length, 2); // 대표 + 후보 H2 1개
      assert.ok(out.includes(body[0]));
      assert.equal(out.includes(body[1]), false);
    });

    it("keeps the primary only when the body has no second H2", () => {
      const flat = "<p>도입부.</p>\n<h2>단일 소제목</h2>\n<p>본문.</p>";
      const out = insertImagesIntoBody(flat, primary, body);
      assert.equal((out.match(/\[##_Image/g) ?? []).length, 1);
      assert.ok(out.includes(primary));
    });
  });

  describe("normalizeTopicName (카테고리·홈주제 매칭)", () => {
    it("absorbs separator differences between app and tistory", () => {
      // 앱 저장값 "ChatGPT · OpenAI" ↔ 티스토리 표기 "ChatGPT & OpenAI"
      assert.equal(normalizeTopicName("ChatGPT · OpenAI"), normalizeTopicName("ChatGPT & OpenAI"));
    });

    it("strips leading dash of child category items", () => {
      // 티스토리 드롭다운의 자식 항목은 "- 프롬프트 엔지니어링" 형태
      assert.equal(normalizeTopicName("- 프롬프트 엔지니어링"), normalizeTopicName("프롬프트 엔지니어링"));
    });

    it("ignores 및/and joining words", () => {
      assert.equal(normalizeTopicName("여행 및 맛집"), normalizeTopicName("여행 맛집"));
      assert.equal(normalizeTopicName("Tips and Tricks"), normalizeTopicName("Tips Tricks"));
    });

    it("does not conflate genuinely different names", () => {
      assert.notEqual(normalizeTopicName("개발 환경"), normalizeTopicName("개발 도구"));
    });
  });

  describe("normalizeTitle (관리자 목록 예약 검증 매칭)", () => {
    it("matches despite punctuation and spacing differences", () => {
      const a = normalizeTitle("Claude Code 무료 vs Pro vs Max, 어디까지 공짜로 되나");
      const b = normalizeTitle("Claude Code 무료 vs Pro vs Max — 어디까지 공짜로 되나");
      assert.equal(a, b);
    });

    it("is case-insensitive", () => {
      assert.equal(normalizeTitle("ChatGPT 가이드"), normalizeTitle("chatgpt 가이드"));
    });
  });

  describe("withImageAlt", () => {
    it("injects alt into the placeholder's JSON options", () => {
      const ph = '[##_Image|kage@abc/def.jpg|CDM|1.3|{"originWidth":1536,"originHeight":1024}_##]';
      const out = withImageAlt(ph, "claude code 사용법 — 설치 가이드");

      assert.match(out, /"alt":"claude code 사용법 — 설치 가이드"/);
      assert.ok(out.startsWith("[##_Image|kage@abc/def.jpg|CDM|1.3|{"));
      assert.ok(out.endsWith("}_##]"));
    });

    it("returns the placeholder unchanged when alt is empty or format is unexpected", () => {
      const ph = '[##_Image|kage@abc/def.jpg|CDM|1.3|{"originWidth":1536}_##]';
      assert.equal(withImageAlt(ph, null), ph);
      assert.equal(withImageAlt(ph, "  "), ph);
      // JSON 옵션 세그먼트가 없는 구형 포맷 — 건드리지 않음 (발행 안전 우선)
      const legacy = "[##_Image|kage@abc/def.jpg|alignCenter|width=100_##]";
      assert.equal(withImageAlt(legacy, "alt 텍스트"), legacy);
    });

    it("does not overwrite an existing alt", () => {
      const ph = '[##_Image|kage@abc/def.jpg|CDM|1.3|{"alt":"기존 설명"}_##]';
      const out = withImageAlt(ph, "새 설명");
      assert.match(out, /"alt":"기존 설명"/);
      assert.equal(out.includes("새 설명"), false);
    });
  });

  describe("required image guarantees", () => {
    const valid = '<p>[##_Image|kage@abc/def.jpg|CDM|1.3|{"alt":"추상적인 문제 해결 흐름"}_##]</p>';

    it("requires at least a representative image with a non-empty alt", () => {
      assert.doesNotThrow(() => assertRequiredImageMarkup(valid));
      assert.throws(() => assertRequiredImageMarkup("<p>이미지 없음</p>"), /대표 이미지/);
      assert.throws(
        () => assertRequiredImageMarkup('<p>[##_Image|kage@abc/def.jpg|CDM|1.3|{}_##]</p>'),
        /alt/
      );
    });

    it("allows multiple body images but requires alt on each", () => {
      // 삽화를 함께 싣는 것이 정상 경로 — 개수로 막지 않는다.
      assert.doesNotThrow(() => assertRequiredImageMarkup(valid.repeat(4)));
      const missingAlt = '<p>[##_Image|kage@x/y.jpg|CDM|1.3|{"originWidth":1536}_##]</p>';
      assert.throws(() => assertRequiredImageMarkup(valid + missingAlt), /본문 이미지 1 alt/);
    });

    it("rejects an implausible number of images", () => {
      assert.throws(() => assertRequiredImageMarkup(valid.repeat(9)), /너무 많습니다/);
    });

    it("rejects when the editor image button cannot be found", async () => {
      const page = {
        locator() {
          return {
            first() { return this; },
            click() { return Promise.resolve(); },
            count() { return Promise.resolve(0); },
          };
        },
      } as unknown as Parameters<typeof uploadBodyImage>[0];
      await assert.rejects(() => uploadBodyImage(page, "/tmp/test.jpg"), /이미지 버튼/);
    });
  });

  describe("TistoryPublishError", () => {
    it("carries step and diagnostics dir for failure routing", () => {
      const err = new TistoryPublishError("[예약 설정] 실패", "예약 설정", "/tmp/diag");
      assert.equal(err.name, "TistoryPublishError");
      assert.equal(err.step, "예약 설정");
      assert.equal(err.diagnosticsDir, "/tmp/diag");
      assert.ok(err instanceof Error);
    });
  });
});
