import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertAdClientReadback,
  assertModeConversionSafe,
  assertPublicCurrentSettings,
  isAllowedHtmlModeDialog,
  isMatchingPostRequest,
  planAdClientCorrection,
  summarizeAdClientResponse,
  type AdClientEditorState,
} from "../src/lib/ad-client-browser";
import { AD_SLOT, SOURCE_AD_CLIENT, TARGET_AD_CLIENT } from "../src/lib/ad-client-correction";

const editorUrl = "https://example.tistory.com/manage/newpost/42";
const original: AdClientEditorState = {
  title: "Exact published title",
  body: ` <p>Keep all whitespace</p>\n<ins class='adsbygoogle' data-ad-slot='${AD_SLOT}' data-ad-client='${SOURCE_AD_CLIENT}'></ins>\n`,
  tags: { text: "tag one tag two", pending: "" },
  category: { text: " Category ", value: "17" },
};

test("pure correction plan retains exact body and metadata with hashes", () => {
  const plan = planAdClientCorrection(original, 42, editorUrl, original.title);
  assert.equal(plan.bodyBefore, original.body);
  assert.equal(plan.bodyAfter, original.body.replace(SOURCE_AD_CLIENT, TARGET_AD_CLIENT));
  assert.equal(plan.replacements, 1);
  assert.match(plan.bodyHashBefore, /^[a-f0-9]{64}$/);
  assert.notEqual(plan.bodyHashBefore, plan.bodyHashAfter);
  assert.deepEqual(plan.tags, original.tags);
  assert.deepEqual(plan.category, original.category);
  plan.tags.text = "mutated backup";
  assert.equal(original.tags.text, "tag one tag two");
});

test("plan refuses wrong post, title, blank body, malformed markup, or pending tags", () => {
  for (const url of [editorUrl + "?draft=1", editorUrl + "#draft", editorUrl + "0", editorUrl + "/"]) {
    assert.throws(() => planAdClientCorrection(original, 42, url));
  }
  for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => planAdClientCorrection(original, id, editorUrl));
  }
  assert.throws(() => planAdClientCorrection(original, 42, editorUrl, original.title + " "));
  for (const body of ["", "   ", "<p>Unclosed", "<html></html>"]) {
    assert.throws(() => planAdClientCorrection({ ...original, body }, 42, editorUrl));
  }
  assert.throws(() => planAdClientCorrection({ ...original, tags: { text: "", pending: "new tag" } }, 42, editorUrl));
});

test("already-correct body has a zero-delta plan", () => {
  const state = { ...original, body: original.body.replace(SOURCE_AD_CLIENT, TARGET_AD_CLIENT) };
  const plan = planAdClientCorrection(state, 42, editorUrl);
  assert.equal(plan.replacements, 0);
  assert.equal(plan.bodyBefore, plan.bodyAfter);
  assert.equal(plan.bodyHashBefore, plan.bodyHashAfter);
});

test("exact readback rejects any body or metadata drift before and after injection", () => {
  const plan = planAdClientCorrection(original, 42, editorUrl);
  assert.doesNotThrow(() => assertAdClientReadback(original, plan, "before"));
  const corrected = { ...original, body: plan.bodyAfter };
  assert.doesNotThrow(() => assertAdClientReadback(corrected, plan, "after"));
  assert.throws(() => assertAdClientReadback(original, plan, "after"));
  for (const drift of [
    { body: plan.bodyAfter + "\n" }, { title: original.title + " " },
    { tags: { text: "changed", pending: "" } },
    { tags: { text: original.tags.text, pending: "pending" } },
    { category: { ...original.category, text: "Other category" } },
    { category: { ...original.category, value: "18" } },
  ]) assert.throws(() => assertAdClientReadback({ ...corrected, ...drift }, plan, "after"));
});

test("basic-mode conversion may drop ads only during an explicit switch, never add them", () => {
  const source = planAdClientCorrection(original, 42, editorUrl);
  const stripped = planAdClientCorrection({ ...original, body: " <p>Keep all whitespace</p>\n" }, 42, editorUrl);
  assert.doesNotThrow(() => assertModeConversionSafe(stripped, source, true));
  assert.throws(() => assertModeConversionSafe(stripped, source, false), /changed the target advertisement count/);
  assert.doesNotThrow(() => assertModeConversionSafe(source, source, false));
  assert.throws(() => assertModeConversionSafe(source, stripped, true), /added target advertisements/);
});

test("alt repair plan keeps the exact source as backup and changes only alt and ad client", () => {
  const image = (alt: string) => `<p>[##_Image|kage@a.jpg|CDM|1.3|{"alt":${JSON.stringify(alt)}}_##]</p>`;
  const state = { ...original, body: image('"quoted" 설명') + original.body };
  const plan = planAdClientCorrection(state, 42, editorUrl, undefined, { repairImageAlt: true });
  assert.equal(plan.bodyBefore, state.body);
  assert.equal(plan.bodyAfter, image("quoted 설명") + original.body.replace(SOURCE_AD_CLIENT, TARGET_AD_CLIENT));
  assert.equal(plan.replacements, 1);
  assert.throws(() => planAdClientCorrection(original, 42, editorUrl, undefined, { repairImageAlt: true }), /No image alt/);
});

test("only scoped Korean HTML mode confirmations are allowed, never restore prompts", () => {
  assert.equal(isAllowedHtmlModeDialog("confirm", "HTML 모드로 변경하시겠습니까?", true), true);
  assert.equal(isAllowedHtmlModeDialog("confirm", "작성 모드를 변경하시겠습니까?\n모드를 변경하면 작성 중인 내용이 변경될 수 있습니다.", true), true);
  for (const message of ["임시저장한 글을 불러오시겠습니까?", "이어서 작성하시겠습니까?", "Are you sure?", "HTML 모드로 변경하시겠습니까? 임시저장을 복원합니다."]) {
    assert.equal(isAllowedHtmlModeDialog("confirm", message, true), false);
  }
  assert.equal(isAllowedHtmlModeDialog("confirm", "HTML 모드로 변경하시겠습니까?", false), false);
  assert.equal(isAllowedHtmlModeDialog("alert", "HTML 모드로 변경하시겠습니까?", true), false);
});

test("save request identity must explicitly match the existing post", () => {
  for (const body of [{ id: 42 }, { id: "42" }, { postId: 42 }, { id: 42, postId: "42" }]) {
    assert.equal(isMatchingPostRequest(body, 42), true);
  }
  for (const body of [null, [], {}, { id: 0 }, { id: 43 }, { id: "042" }, { id: 42, postId: 43 }, { post: { id: 42 } }]) {
    assert.equal(isMatchingPostRequest(body, 42), false);
  }
});

test("response summary never infers success or exposes request/response secrets", () => {
  assert.deepEqual(summarizeAdClientResponse(200, { success: true, token: "secret" }), { status: 200, success: true });
  assert.deepEqual(summarizeAdClientResponse(403, { success: false, error: "sensitive" }), { status: 403, success: false });
  for (const body of [null, "<html>login</html>", {}, { success: "true" }, { code: 0 }, { status: "success" }, { result: { success: true } }]) {
    assert.deepEqual(summarizeAdClientResponse(200, body), { status: 200, success: null });
  }
  assert.deepEqual(summarizeAdClientResponse(null, null), { status: null, success: null });
});

test("only already-public current-date settings pass, without selecting defaults", () => {
  const settings = {
    visibility: [{ id: "radio20", value: "20" }],
    dateButtons: [{ text: "현재", selected: true }, { text: "예약", selected: false }],
    date: "2026. 9. 20.", hour: "10", minute: "30",
  };
  assert.doesNotThrow(() => assertPublicCurrentSettings(settings));
  assert.doesNotThrow(() => assertPublicCurrentSettings({ ...settings, visibility: [{ id: "open20", value: "20" }] }));
  assert.doesNotThrow(() => assertPublicCurrentSettings({ ...settings, dateButtons: [
    { text: "2026-09-18 19:30", selected: true }, { text: "현재", selected: false }, { text: "예약", selected: false },
  ] }));
  for (const visibility of [[], [{ id: "radio0", value: "0" }], [{ id: "radio15", value: "15" }], [{ id: "unknown", value: "20" }], [{ id: "radio20", value: "0" }]]) {
    assert.throws(() => assertPublicCurrentSettings({ ...settings, visibility }));
  }
  for (const dateButtons of [[], [{ text: "예약", selected: true }], [{ text: "현재", selected: false }], [{ text: "Unknown", selected: true }], settings.dateButtons.map((button) => ({ ...button, selected: true }))]) {
    assert.throws(() => assertPublicCurrentSettings({ ...settings, dateButtons }));
  }
});

test("accepts the observed HTML-mode warning only during an explicit mode switch", () => {
  const message = "작성 모드를 변경하시겠습니까?\n현재 서식이 유지되지 않을 수 있습니다.";
  assert.equal(isAllowedHtmlModeDialog("confirm", message, true), true);
  assert.equal(isAllowedHtmlModeDialog("confirm", message, false), false);
});
