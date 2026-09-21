import assert from "node:assert/strict";
import { it } from "node:test";
import { DRAFT_SYSTEM_PROMPT } from "../src/lib/anthropic";

it("asks for answer-first, evidence-grounded drafts without appearance quotas or invented experience", () => {
  assert.match(DRAFT_SYSTEM_PROMPT, /답과 적용 조건/);
  assert.match(DRAFT_SYSTEM_PROMPT, /체류시간을 위해 답을 숨기거나 뒤로 미루지/);
  assert.match(DRAFT_SYSTEM_PROMPT, /공식 문서 URL.*직접 Markdown 링크/);
  assert.match(DRAFT_SYSTEM_PROMPT, /AUTHOR_EVIDENCE가 없으면/);
  assert.match(DRAFT_SYSTEM_PROMPT, /SYSTEM_CONTEXT는 작성 시점 참고/);
  assert.match(DRAFT_SYSTEM_PROMPT, /가상 예시라고 표시/);
  assert.match(DRAFT_SYSTEM_PROMPT, /원인을 좁히는 단서이지 원인의 증명이 아닙니다/);
  assert.match(DRAFT_SYSTEM_PROMPT, /진행 중\/완료 후의 차이/);
  assert.match(DRAFT_SYSTEM_PROMPT, /계정당\/노트북당\/파일당/);
  assert.doesNotMatch(DRAFT_SYSTEM_PROMPT, /AI 생성 이미지 4장|정의문.*곳곳에 박아/);
  assert.doesNotMatch(DRAFT_SYSTEM_PROMPT, /체류를 유도|모든 답을 요약해 끝내지|글당 \*\*2개 이상|글당 1개 이상 권장|CTR|8주 실측/);
});
