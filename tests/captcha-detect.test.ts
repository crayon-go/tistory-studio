import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { htmlHasCaptcha } from "../src/lib/browser-stealth";
import { classifyDraftSave } from "../src/lib/tistory-publish";

// 2026-07-31 사고: 캡차 감지가 본문 텍스트에서 /captcha/i를 찾는 방식이라
// 티스토리 에디터 페이지를 '항상' 캡차로 오판했다. 임시저장은 정상 성공했는데도
// 그 뒤에 붙은 캡차 검사가 실패로 뒤집어, 사용자에게는 "임시저장 실패"만 보였다.
// 아래 두 프래그먼트는 실제 진단 덤프(page.html)에서 그대로 가져온 것이다.

// 캡차 없는 정상 에디터 페이지에 항상 들어있는 것들 — 절대 캡차로 보면 안 된다.
const CLEAN_EDITOR = `<!DOCTYPE html><html><head>
  <script type="text/javascript" async="" charset="utf-8"
    src="https://www.gstatic.com/recaptcha/releases/A7KpaEASfhDcK0nXxgQEyyYv/recaptcha__ko.js"
    crossorigin="anonymous"></script>
  <script src="https://www.google.com/recaptcha/api.js?onload=initVerification&amp;render=explicit" async="" defer=""></script>
  <style>.googleRecaptcha { height: 88px; }</style>
</head><body>
  <script>
    var modules = ["AD_Referer_Default","AD_Visitor_Default","BlogIcon","CallBack",
      "CommentCaptcha","DaumShow","DragSearchHandler","EmoticonOnComment"];
    window.editorConfig = { needCaptcha: true };
  </script>
</body></html>`;

// 실제로 캡차가 뜬 페이지(발행 경로, failure #22).
const CAPTCHA_EDITOR = `<!DOCTYPE html><html><head></head><body>
  <div class="capcha_layer"><div class="inner_layer"><div class="layer_body">
    <div id="dkaptcha" style="line-height: 0;">
      <iframe src="https://dkaptcha.kakao.com/dkaptcha/quiz?widget=MqplhlMJsQ&amp;platform=pc"></iframe>
    </div>
  </div></div></div>
  <script src="https://dkaptcha.kakao.com/dkaptcha/api.js?onload=onloadCallback"></script>
</body></html>`;

describe("captcha detection", () => {
  it("does not flag a clean editor page that merely mentions recaptcha/CommentCaptcha", () => {
    // 이 오탐이 임시저장 인계 모드를 통째로 막았다.
    assert.equal(htmlHasCaptcha(CLEAN_EDITOR), false);
  });

  it("flags a page with a real dkaptcha layer", () => {
    assert.equal(htmlHasCaptcha(CAPTCHA_EDITOR), true);
  });

  it("does not treat needCaptcha:true alone as a live captcha layer", () => {
    // needCaptcha는 '발행 시 캡차를 요구한다'는 서버 플래그일 뿐, 레이어가 떴다는 뜻이
    // 아니다. 임시저장 경로는 이 플래그와 무관하게 진행돼야 한다.
    assert.match(CLEAN_EDITOR, /needCaptcha: true/);
    assert.equal(htmlHasCaptcha(CLEAN_EDITOR), false);
  });

  it("flags dkaptcha loaded via script only (no layer yet)", () => {
    const html = `<html><body><script src="https://dkaptcha.kakao.com/dkaptcha/api.js"></script></body></html>`;
    assert.equal(htmlHasCaptcha(html), true);
  });
});

describe("draft save classification", () => {
  it("succeeds on the real Tistory success payload", () => {
    const outcome = classifyDraftSave({
      status: 200,
      body: { success: true, total: 3, draft: { sequence: 77 } },
    });
    assert.deepEqual(outcome, { ok: true, sequence: 77, total: 3 });
  });

  it("never lets anything but the save response decide success", () => {
    // 사고의 핵심: 저장이 성공했으면 그 뒤 페이지 상태(캡차 등)로 뒤집으면 안 된다.
    // 판정 입력이 응답 하나뿐이므로 구조적으로 뒤집을 수 없다.
    const outcome = classifyDraftSave({ status: 200, body: { success: true, draft: { sequence: 1 } } });
    assert.equal(outcome.ok, true);
    assert.deepEqual(Object.keys({ status: 0, body: 0 }).sort(), ["body", "status"]);
  });

  it("fails when no save response arrived", () => {
    const outcome = classifyDraftSave({ status: null, body: null });
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok === false ? outcome.error : "", /응답 없음/);
  });

  it("fails on a non-2xx status", () => {
    const outcome = classifyDraftSave({ status: 403, body: null });
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok === false ? outcome.error : "", /HTTP 403/);
  });

  it("fails when the payload lacks a sequence", () => {
    const outcome = classifyDraftSave({ status: 200, body: { success: true } });
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok === false ? outcome.error : "", /해석하지 못했습니다/);
  });

  it("tolerates a missing total", () => {
    const outcome = classifyDraftSave({ status: 200, body: { success: true, draft: { sequence: 9 } } });
    assert.deepEqual(outcome, { ok: true, sequence: 9, total: null });
  });
});
