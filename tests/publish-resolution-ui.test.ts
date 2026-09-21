import assert from "node:assert/strict";
import { it } from "node:test";
import { promptPublishResolution } from "../src/components/PublishBar";

const item = { title: "Test draft", mode: "draft" as const, postId: null, handoffAt: null, url: null };
const absence = "임시저장함과 글 목록 모두 확인: 해당 글 없음";

function dialogs(answers: Array<string | null>, confirmed = true) {
  const messages: string[] = [];
  return {
    messages,
    confirm(message?: string) { messages.push(message ?? ""); return confirmed; },
    prompt(message?: string) { messages.push(message ?? ""); return answers.shift() ?? null; },
  };
}

it("requires explicit inspection of both locations and does not generate a default absence note", () => {
  const unsafe = dialogs(["예약 없음"]);
  assert.throws(() => promptPublishResolution(item, "confirmed_absent", unsafe), /임시저장함과 글 목록/);
  assert.match(unsafe.messages[0], /임시저장함.*전체 글 목록.*예약\/공개\/비공개/);
  assert.match(unsafe.messages[1], new RegExp(absence));
  assert.equal(promptPublishResolution(item, "confirmed_absent", dialogs([absence], false)), null);
  assert.equal(promptPublishResolution(item, "confirmed_absent", dialogs([null])), null);
  assert.deepEqual(promptPublishResolution(item, "confirmed_absent", dialogs([absence])), {
    outcome: "confirmed_absent", note: absence,
  });
});

it("collects a verified draft number and describes handoff rather than publication", () => {
  const ui = dialogs(["제목과 본문 확인", "77"]);
  assert.deepEqual(promptPublishResolution(item, "confirmed_draft", ui), {
    outcome: "confirmed_draft", note: "제목과 본문 확인", draftSequence: 77,
  });
  assert.match(ui.messages[0], /아직 발행된 글이 아니며 인계 대기열/);
  assert.throws(() => promptPublishResolution(item, "confirmed_draft", dialogs(["checked", "0"])), /임시저장 번호/);
});

it("requires actual URL and timezone-qualified time for a restored no-post publication", () => {
  const publish = { ...item, mode: "publish" as const };
  assert.throws(() => promptPublishResolution(publish, "confirmed_scheduled", dialogs(["checked", ""])), /실제 글 URL/);
  assert.throws(() => promptPublishResolution(publish, "confirmed_scheduled", dialogs(["checked", "https://test.tistory.com/123", "2026-10-01T09:00:00"])), /시간대/);
  assert.deepEqual(promptPublishResolution(publish, "confirmed_scheduled", dialogs(["checked", "https://test.tistory.com/123", "2026-10-01T09:00:00+09:00"])), {
    outcome: "confirmed_scheduled", note: "checked", url: "https://test.tistory.com/123", scheduledAt: "2026-10-01T00:00:00.000Z",
  });
});
