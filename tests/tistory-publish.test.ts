import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Page } from "playwright";
import { buildPublishHtml } from "../src/lib/publish-plan";
import {
  insertImageAfterSummary,
  insertImagesIntoBody,
  assertRequiredImageMarkup,
  normalizeTopicName,
  normalizeTitle,
  withImageAlt,
  uploadBodyImage,
  TistoryPublishError,
  associateBodyImageAlts,
  submitDraftSave,
  submitScheduledPost,
  isAutosaveRestorePrompt,
  type UploadParams,
} from "../src/lib/tistory-publish";

// 발행 경로 중 브라우저 없이 검증 가능한 순수 로직.
// (셀렉터·브라우저 흐름은 scripts/tistory-inspect.ts 라이브 검증으로 커버)
describe("tistory-publish pure logic", () => {
  describe("isAutosaveRestorePrompt", () => {
    it("recognizes only the autosave restore confirm", () => {
      const restore = "2026. 10. 1. 11:41에 저장된 글이 있습니다.\n이어서 작성하시겠습니까?";
      assert.equal(isAutosaveRestorePrompt("confirm", restore), true);
      assert.equal(isAutosaveRestorePrompt("alert", restore), false);
      assert.equal(isAutosaveRestorePrompt("confirm", "발행하시겠습니까?"), false);
      assert.equal(isAutosaveRestorePrompt("beforeunload", ""), false);
    });
  });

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

    it("inserts all images into real buildPublishHtml output from Markdown ## sections", () => {
      const rendered = buildPublishHtml("Introduction.\n\n## First\n\nOne.\n\n## Second\n\nTwo.\n\n## Third\n\nThree.", "Summary.");
      assert.match(rendered, /<h3[\s>]/);
      const out = insertImagesIntoBody(rendered, primary, body);
      assert.equal((out.match(/\[##_Image\|/g) ?? []).length, 3);
      const headings = [...out.matchAll(/<h3[\s>]/g)].map((match) => match.index!);
      assert.ok(out.indexOf(primary) < headings[0]);
      assert.ok(out.indexOf(body[0]) > headings[0] && out.indexOf(body[0]) < headings[1]);
      assert.ok(out.indexOf(body[1]) > headings[1] && out.indexOf(body[1]) < headings[2]);
      assert.equal(
        out.replace(/<p>\[##_Image\|[\s\S]*?_##\]<\/p>/g, "").replace(/>\s+</g, "><").trim(),
        rendered.replace(/>\s+</g, "><").trim()
      );
    });

    it("prefers h3 sections even when a legacy h2 title is present", () => {
      const rendered = "<h2>Title</h2>" + buildPublishHtml("Intro.\n\n## First\n\nOne.\n\n## Second\n\nTwo.", null);
      const out = insertImagesIntoBody(rendered, primary, body);
      assert.equal(out.includes(body[0]), false);
      assert.equal(out.includes(body[1]), false);
    });

    it("keeps only the representative image for two content sections", () => {
      const short = "<p>도입부.</p>\n<h2>A</h2>\n<p>1</p>\n<h2>B</h2>\n<p>2</p>";
      const out = insertImagesIntoBody(short, primary, body);
      assert.equal((out.match(/\[##_Image/g) ?? []).length, 1);
      assert.equal(out.includes(body[0]), false);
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
    it("associates surviving uploads with their own descriptions after a middle failure", () => {
      const survivors = [
        { alt: "first successful image" },
        { alt: "third successful image" },
      ];
      const placeholders = ["first", "third"].map((name) => `[##_Image|kage@${name}.jpg|CDM|1.3|{}_##]`);
      const out = associateBodyImageAlts(placeholders, survivors);
      assert.match(out[0], /first.jpg.*"alt":"first successful image"/);
      assert.match(out[1], /third.jpg.*"alt":"third successful image"/);
      assert.throws(() => associateBodyImageAlts(placeholders.slice(1), survivors), /cannot safely associate/);
      assert.throws(() => associateBodyImageAlts([...placeholders, placeholders[0]], survivors), /cannot safely associate/);
    });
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

    it("strips quotes and angle brackets that Tistory renders unescaped into alt", () => {
      const ph = '[##_Image|kage@abc/def.jpg|CDM|1.3|{}_##]';
      const out = withImageAlt(ph, '"port already in use" 뜰 때 <b>순서</b>');
      assert.match(out, /"alt":"port already in use 뜰 때 b순서\/b"/);
      assert.equal(withImageAlt(ph, '""'), ph);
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

describe("mocked final submission boundaries", () => {
  const planned = new Date(2026, 8, 21, 9, 7);
  const params: UploadParams = { title: "Test", html: "<p>Body</p>", tags: [], category: null, thumbnailPath: null, scheduledAt: planned };

  function mockPage(values: Record<string, string> = {}, failure?: string) {
    const events: string[] = [];
    const readback: Record<string, string> = {
      ".box_date": "2026. 9. 21.", "#dateHour": "09", "#dateMinute": "07", "button.btn_date.on": "예약", ...values,
    };
    const locator = (selector: string): unknown => ({
      first() { return this; },
      locator,
      async waitFor() {},
      async click(options: { trial?: boolean }) { events.push(options.trial ? "trial" : "click"); },
      async inputValue() { if (failure === selector) throw new Error("read failed"); return readback[selector]; },
      async textContent() { if (failure === selector) throw new Error("read failed"); return readback[selector]; },
    });
    const page = {
      locator,
      async waitForTimeout() {},
      async waitForResponse() {
        events.push("listen");
        return { ok: () => true, status: () => 200, json: async () => ({ success: true, draft: { sequence: 42 } }) };
      },
    } as unknown as Page;
    return { page, events };
  }

  it("checks readback and fences before the real scheduled click", async () => {
    const { page, events } = mockPage();
    await submitScheduledPost(page, { ...params, onSubmissionStart: () => { events.push("fence"); } });
    assert.deepEqual(events, ["trial", "fence", "click"]);
  });

  for (const [selector, wrong] of [[".box_date", "2026. 10. 21."], ["#dateHour", "10"], ["#dateMinute", "08"], ["button.btn_date.on", "현재"], [".box_date", "?"]]) {
    it(`fails closed on incorrect ${selector}=${wrong}`, async () => {
      const { page, events } = mockPage({ [selector]: wrong });
      await assert.rejects(() => submitScheduledPost(page, { ...params, onSubmissionStart: () => { events.push("fence"); } }), /readback mismatch/);
      assert.deepEqual(events, ["trial"]);
    });
  }

  for (const selector of [".box_date", "#dateHour", "#dateMinute", "button.btn_date.on"]) {
    it(`fails closed when ${selector} cannot be read`, async () => {
      const { page, events } = mockPage({}, selector);
      await assert.rejects(() => submitScheduledPost(page, params), /read failed/);
      assert.deepEqual(events, ["trial"]);
    });
  }

  it("fences draft saving before listening for its response and dispatching the click", async () => {
    const { page, events } = mockPage();
    const result = await submitDraftSave(page, { ...params, onSubmissionStart: () => { events.push("fence"); } });
    assert.deepEqual(events, ["trial", "fence", "listen", "click"]);
    assert.equal(result.draftSequence, 42);
  });

  it("never submits a draft if its durable fence fails", async () => {
    const { page, events } = mockPage();
    await assert.rejects(() => submitDraftSave(page, { ...params, onSubmissionStart: () => { throw new Error("DB fence failed"); } }), /DB fence failed/);
    assert.deepEqual(events, ["trial"]);
  });
});
