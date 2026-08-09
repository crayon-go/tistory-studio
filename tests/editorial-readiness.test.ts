import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { writeValidThumbnail } from "./thumbnail-test-utils";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-editorial-ready-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let store: typeof import("../src/lib/content-audit-store");
let route: typeof import("../src/app/api/publish/ready/[draftId]/route");

before(async () => {
  dbMod = await import("../src/lib/db");
  store = await import("../src/lib/content-audit-store");
  route = await import("../src/app/api/publish/ready/[draftId]/route");
});

beforeEach(() => {
  dbMod.db().exec("DELETE FROM draft_editorial_reviews; DELETE FROM draft_content_audits; DELETE FROM draft_thumbnails; DELETE FROM drafts; DELETE FROM topics;");
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("readiness gate (hard blocks only)", () => {
  // 정책 변경: 발행대기 전환은 품질·편집 평가 게이트를 적용하지 않는다(품질은 생성 시점 책임).
  // 발행을 물리적으로 막는 기계적 필수조건(대표 이미지·카테고리)만 차단한다.
  function insertReviewDraft(conn: ReturnType<typeof dbMod.db>, options: { thumbnail: boolean }) {
    const topic = conn.prepare("INSERT INTO topics (title, keyword, category, status) VALUES ('테스트 키워드 운영 가이드', '테스트 키워드', 'AI', 'review')").run();
    const paragraph = "테스트 키워드 운영은 준비와 확인을 나누면 비개발자도 안전하게 진행할 수 있습니다. 각 단계에서 확인할 기준과 결과를 구체적으로 설명합니다.";
    const body = [paragraph, "- [ ] 준비 확인", "- [ ] 결과 확인", ...[1, 2, 3, 4].flatMap((i) => [
      `## 실행 단계 ${i}`,
      ...Array.from({ length: 8 }, (_, j) => `${paragraph} 단계 ${i}의 확인 항목 ${j + 1}은 앞선 내용과 구분해 점검합니다.`),
    ])].join("\n\n");
    const draft = conn.prepare(
      `INSERT INTO drafts (topic_id, title, body_md, tags, meta_description, selected_thumbnail_key,
                           tistory_category, editorial_policy_version)
       VALUES (?, '테스트 키워드 운영 절차와 확인 기준 안내', ?, '테스트,키워드,운영,가이드', ?, ?, 'AI', '2026-07-editorial-v1')`
    ).run(topic.lastInsertRowid, body, "테스트 키워드 운영 절차에서 준비할 항목과 실행 뒤 확인할 결과를 비개발자도 이해할 수 있도록 단계별로 설명합니다.", options.thumbnail ? "main" : null);
    const draftId = Number(draft.lastInsertRowid);
    store.insertDraftContentAudit(conn, {
      draftId, draftRevision: 0, title: "테스트 키워드 운영 절차와 확인 기준 안내",
      metaDescription: "테스트 키워드 운영 절차에서 준비할 항목과 실행 뒤 확인할 결과를 비개발자도 이해할 수 있도록 단계별로 설명합니다.",
      bodyMd: body, modelId: "test", generatedAt: "2026-07-12",
      evidenceBundle: { policyVersion: "2026-07-content-safety-v1", collectedAt: "2026-07-12", entries: [] }, collectionErrors: [],
    });
    return draftId;
  }

  it("promotes opted-in drafts without editorial PASS (quality gate removed)", async () => {
    const conn = dbMod.db();
    const draftId = insertReviewDraft(conn, { thumbnail: true });
    await writeValidThumbnail(tmpDir, draftId);
    // 편집 평가 PASS 기록이 없어도 발행대기 전환 성공.
    const res = await route.POST(new Request("http://localhost", { method: "POST" }), { params: Promise.resolve({ draftId: String(draftId) }) });
    assert.equal(res.status, 200);
    assert.equal((conn.prepare("SELECT status FROM topics WHERE id = (SELECT topic_id FROM drafts WHERE id = ?)").get(draftId) as { status: string }).status, "ready");
  });

  it("still blocks a hard requirement (missing thumbnail)", async () => {
    const conn = dbMod.db();
    const draftId = insertReviewDraft(conn, { thumbnail: false });
    // 대표 이미지 미선택 → 400(대표 이미지 없음)으로 차단.
    const res = await route.POST(new Request("http://localhost", { method: "POST" }), { params: Promise.resolve({ draftId: String(draftId) }) });
    assert.equal(res.status, 400);
    assert.match((await res.json() as { error: string }).error, /대표 이미지/);
  });
});
