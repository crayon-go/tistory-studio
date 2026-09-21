import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { writeValidThumbnail } from "./thumbnail-test-utils";
import { validateThumbnailBuffer } from "../src/lib/thumbnail-quality";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-publish-batch-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let batchMod: typeof import("../src/lib/publish-batch");
let thumbnailRoute: typeof import("../src/app/api/drafts/[id]/thumbnails/route");

before(async () => {
  dbMod = await import("../src/lib/db");
  batchMod = await import("../src/lib/publish-batch");
  thumbnailRoute = await import("../src/app/api/drafts/[id]/thumbnails/route");
});

beforeEach(() => {
  dbMod.db().exec("DELETE FROM publish_job_items; DELETE FROM jobs; DELETE FROM posts; DELETE FROM drafts; DELETE FROM topics; DELETE FROM settings;");
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("publish batch planning and enqueue", () => {
  it("shares quality planning, snapshots upload input, and deduplicates an active batch", async () => {
    const { draftId } = insertReadyDraft();
    await writeValidThumbnail(tmpDir, draftId);
    const plan = await batchMod.buildPublishPlan(new Date("2026-07-10T12:00:00+09:00"));
    assert.equal(plan.readyCount, 1);
    assert.equal(plan.schedule[0].blockingIssues, 0);
    assert.equal(plan.schedule[0].upload.category, "AI");
    assert.match(plan.schedule[0].upload.html, /테스트 키워드/);
    assert.match(plan.schedule[0].upload.thumbnailHash, /^[a-f0-9]{64}$/);
    assert.match(plan.schedule[0].upload.imageAlt, /대표 개념 삽화/);
    const cache = dbMod.db().prepare("SELECT payload FROM draft_thumbnails WHERE draft_id = ?")
      .get(draftId) as { payload: string };
    assert.equal(JSON.parse(cache.payload).slots[0].candidate.validation.passed, true);

    const first = await batchMod.enqueuePublishBatch(new Date("2026-07-10T12:00:00+09:00"));
    const duplicate = await batchMod.enqueuePublishBatch(new Date("2026-07-10T12:00:00+09:00"));
    assert.equal(first.inserted, true);
    assert.equal(duplicate.inserted, false);
    assert.equal(duplicate.batch.id, first.batch.id);
    assert.equal(first.batch.items[0].draftId, draftId);
    assert.equal(first.batch.items[0].status, "pending");
    const payload = dbMod.db().prepare("SELECT payload FROM publish_job_items WHERE job_id = ?")
      .get(first.batch.id) as { payload: string };
    assert.equal((JSON.parse(payload.payload) as { category: string }).category, "AI");
    assert.equal((await batchMod.buildPublishPlan(new Date("2026-07-10T12:00:00+09:00"))).total, 0);
  });

  it("blocks missing files and hash mismatches", async () => {
    const missing = insertReadyDraft();
    let plan = await batchMod.buildPublishPlan();
    assert.equal(plan.schedule[0].checks.some((check) => check.area === "thumbnail" && check.level === "block"), true);

    dbMod.db().prepare("DELETE FROM drafts WHERE id = ?").run(missing.draftId);
    const current = insertReadyDraft();
    const buffer = await writeValidThumbnail(tmpDir, current.draftId);
    const validation = await validateThumbnailBuffer(buffer, { ocr: false });
    const candidate = {
      id: "stale",
      source: "legacy",
      modelTag: "legacy",
      url: "/stale.jpg",
      ext: "jpg",
      contentHash: "0".repeat(64),
      promptVersion: "legacy",
      brief: {
        subject: "테스트",
        readerPromise: "테스트",
        composition: "테스트",
        visualEvidence: [],
        prohibited: [],
        altText: "테스트 대표 이미지",
      },
      altText: "테스트 대표 이미지",
      validation: { ...validation, sha256: "0".repeat(64) },
    };
    dbMod.db().prepare(
      "INSERT INTO draft_thumbnails (draft_id, payload) VALUES (?, ?)"
    ).run(current.draftId, JSON.stringify({ slots: [{ key: "main", status: "done", candidate }], generatedAt: "now" }));
    plan = await batchMod.buildPublishPlan();
    assert.match(
      plan.schedule[0].checks.find((check) => check.area === "thumbnail")?.detail ?? "",
      /hash mismatch/
    );
  });

  it("upgrades stale legacy cache metadata instead of blocking it", async () => {
    const { draftId } = insertReadyDraft();
    await writeValidThumbnail(tmpDir, draftId);
    dbMod.db().prepare("INSERT INTO draft_thumbnails (draft_id, payload) VALUES (?, ?)").run(
      draftId,
      JSON.stringify({
        slots: [{
          key: "main",
          status: "done",
          candidate: { id: "old", source: "azure-openai-2", url: "/old", ext: "jpg" },
        }],
        generatedAt: "old",
      })
    );
    const plan = await batchMod.buildPublishPlan();
    assert.equal(plan.schedule[0].blockingIssues, 0);
    const payload = JSON.parse((dbMod.db().prepare("SELECT payload FROM draft_thumbnails WHERE draft_id = ?")
      .get(draftId) as { payload: string }).payload);
    assert.equal(payload.slots[0].candidate.validation.passed, true);
    assert.match(payload.slots[0].candidate.url, /\?v=/);
  });

  it("clears selection and cache when thumbnail files are deleted", async () => {
    const { draftId } = insertReadyDraft();
    await writeValidThumbnail(tmpDir, draftId);
    await batchMod.buildPublishPlan();
    const response = await thumbnailRoute.DELETE(new Request("http://localhost", { method: "DELETE" }), {
      params: Promise.resolve({ id: String(draftId) }),
    });
    assert.equal(response.status, 200);
    const draft = dbMod.db().prepare("SELECT selected_thumbnail_key FROM drafts WHERE id = ?").get(draftId) as {
      selected_thumbnail_key: string | null;
    };
    assert.equal(draft.selected_thumbnail_key, null);
    assert.equal(dbMod.db().prepare("SELECT 1 FROM draft_thumbnails WHERE draft_id = ?").get(draftId), undefined);
    await assert.rejects(() => fs.promises.access(path.join(tmpDir, "thumbnails", String(draftId), "main.jpg")));
  });

  it("rejects a batch only for mechanical hard blocks (missing thumbnail)", async () => {
    // 대표 이미지 없음 = 발행을 물리적으로 막는 하드블록 → 배치 거부.
    insertReadyDraft({ body: "너무 짧은 본문" });
    await assert.rejects(() => batchMod.enqueuePublishBatch(), /발행 필수 항목 누락/);
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) AS count FROM jobs").get() as { count: number }).count, 0);
  });

  it("does not block publishing on quality-only blocks (short body)", async () => {
    // 짧은 본문은 품질 block이지만 발행을 막지 않는다(품질은 생성 시점 책임).
    // 대표 이미지·카테고리 등 하드블록만 충족하면 발행 배치가 진행된다.
    const { draftId } = insertReadyDraft({ body: "너무 짧은 본문" });
    await writeValidThumbnail(tmpDir, draftId);
    const plan = await batchMod.buildPublishPlan(new Date("2026-07-10T12:00:00+09:00"));
    // 품질 block은 여전히 표시되지만(가시성) 하드블록은 0이어야 한다.
    assert.equal(plan.schedule[0].blockingIssues > 0, true);
    assert.equal(plan.schedule[0].hardBlockingIssues, 0);
    const result = await batchMod.enqueuePublishBatch(new Date("2026-07-10T12:00:00+09:00"));
    assert.equal(result.inserted, true);
  });

  it("releases items orphaned by a batch that died before the item loop", async () => {
    const { draftId, topicId } = insertReadyDraft();
    await writeValidThumbnail(tmpDir, draftId);
    const first = await batchMod.enqueuePublishBatch(new Date("2026-07-10T12:00:00+09:00"));
    // 세션 실패/즉시 취소로 job만 종료되고 항목은 pending으로 남은 상황.
    dbMod.db().prepare("UPDATE jobs SET status = 'cancelled' WHERE id = ?").run(first.batch.id);
    assert.equal(
      (dbMod.db().prepare("SELECT status FROM publish_job_items WHERE job_id = ?").get(first.batch.id) as { status: string }).status,
      "pending"
    );
    // 정리 없이는 이 초안이 영구히 제외된다 → 다음 배치가 비어버린다.
    const plan = await batchMod.buildPublishPlan(new Date("2026-07-11T12:00:00+09:00"));
    assert.equal(plan.readyCount, 1);
    assert.equal(plan.schedule[0].draftId, draftId);
    assert.equal(
      (dbMod.db().prepare("SELECT status FROM publish_job_items WHERE job_id = ?").get(first.batch.id) as { status: string }).status,
      "cancelled"
    );
    const next = await batchMod.enqueuePublishBatch(new Date("2026-07-11T12:00:00+09:00"));
    assert.equal(next.inserted, true);
    assert.notEqual(next.batch.id, first.batch.id);
    assert.equal(next.batch.items[0].topicId, topicId);
  });

  it("keeps an orphan that already carries a submission fence", async () => {
    const { draftId } = insertReadyDraft();
    await writeValidThumbnail(tmpDir, draftId);
    const first = await batchMod.enqueuePublishBatch(new Date("2026-07-10T12:00:00+09:00"));
    const post = dbMod.db().prepare(
      "INSERT INTO posts (draft_id, scheduled_at, published_at) VALUES (?, '2026-07-11T00:00:00.000Z', NULL)"
    ).run(draftId);
    dbMod.db().prepare("UPDATE publish_job_items SET post_id = ? WHERE job_id = ?")
      .run(post.lastInsertRowid, first.batch.id);
    dbMod.db().prepare("UPDATE jobs SET status = 'failed' WHERE id = ?").run(first.batch.id);
    // 제출 흔적이 있으면 사람 확인 대상이므로 자동 정리하지 않는다.
    const plan = await batchMod.buildPublishPlan(new Date("2026-07-11T12:00:00+09:00"));
    assert.equal(plan.total, 0);
    assert.equal(
      (dbMod.db().prepare("SELECT status FROM publish_job_items WHERE job_id = ?").get(first.batch.id) as { status: string }).status,
      "uncertain"
    );
  });

  it("surfaces current-policy evidence blocks but no longer prevents publishing", async () => {
    // 정책 변경: 품질·근거 안전 block은 발행을 막지 않고 경고로만 표시된다(생성 시점 책임).
    // 검사 자체는 여전히 계산되어 UI에 노출되지만 하드블록이 아니면 배치는 진행된다.
    const { draftId } = insertReadyDraft();
    const conn = dbMod.db();
    conn.prepare("UPDATE drafts SET body_md = '제가 직접 설치해 보니 실패했습니다.\n\n' || body_md WHERE id = ?")
      .run(draftId);
    conn.prepare(
      `INSERT INTO draft_content_audits
         (draft_id, draft_revision, policy_version, model_id, generated_at,
          evidence_bundle, collection_errors, claim_audit)
       VALUES (?, 0, '2026-07-content-safety-v1', 'test', '2026-07-12', ?, '[]', '{}')`
    ).run(draftId, JSON.stringify({
      policyVersion: "2026-07-content-safety-v1",
      collectedAt: "2026-07-12T00:00:00.000Z",
      entries: [],
    }));

    await writeValidThumbnail(tmpDir, draftId);
    const plan = await batchMod.buildPublishPlan(new Date("2026-07-10T12:00:00+09:00"));
    // 근거 block은 여전히 표시된다(가시성 유지).
    assert.equal(
      plan.schedule[0].checks.some((check) => check.label === "경험 근거" && check.level === "block"),
      true
    );
    // 그러나 하드블록이 아니므로 발행 배치는 진행된다.
    assert.equal(plan.schedule[0].hardBlockingIssues, 0);
    const result = await batchMod.enqueuePublishBatch(new Date("2026-07-10T12:00:00+09:00"));
    assert.equal(result.inserted, true);
  });

  for (const status of ["failed", "cancelled", "succeeded"]) {
    it(`recovers a ${status} job's draft submission as uncertain, not retryable`, async () => {
      dbMod.setSetting(dbMod.PUBLISH_MODE_KEY, "draft");
      const { draftId } = insertReadyDraft();
      await writeValidThumbnail(tmpDir, draftId);
      const { batch } = await batchMod.enqueuePublishBatch();
      const conn = dbMod.db();
      conn.prepare("UPDATE publish_job_items SET status = 'submitting' WHERE job_id = ?").run(batch.id);
      conn.prepare("UPDATE jobs SET status = ? WHERE id = ?").run(status, batch.id);
      const recovered = batchMod.getActivePublishBatch();
      assert.equal(recovered?.id, batch.id);
      assert.equal(recovered?.items[0].status, "uncertain");
      assert.equal(recovered?.items[0].postId, null);
      assert.equal((await batchMod.buildPublishPlan()).total, 0);
    });
  }

  it("counts a post and its submission fence only once in daily schedule capacity", async () => {
    const conn = dbMod.db();
    const now = new Date(2026, 6, 10, 12);
    const scheduledAt = new Date(2026, 6, 11, 8).toISOString();
    dbMod.setSetting(dbMod.DAILY_PUBLISH_COUNT_KEY, "2");
    const first = insertReadyDraft();
    await writeValidThumbnail(tmpDir, first.draftId);
    const { batch } = await batchMod.enqueuePublishBatch(now);
    const post = conn.prepare("INSERT INTO posts (draft_id, scheduled_at, published_at) VALUES (?, ?, NULL)")
      .run(first.draftId, scheduledAt);
    conn.prepare("UPDATE publish_job_items SET status = 'uncertain', post_id = ?, scheduled_at = ? WHERE job_id = ?")
      .run(post.lastInsertRowid, scheduledAt, batch.id);
    conn.prepare("UPDATE jobs SET status = 'failed' WHERE id = ?").run(batch.id);
    const next = insertReadyDraft();
    await writeValidThumbnail(tmpDir, next.draftId);
    const plan = await batchMod.buildPublishPlan(now);
    assert.equal(plan.total, 1);
    assert.equal(plan.schedule[0].draftId, next.draftId);
    assert.equal(plan.schedule[0].dayOffset, 0);
    assert.equal(plan.schedule[0].slot, 1);
  });

  it("reserves draft-box capacity for unknown draft submissions", async () => {
    dbMod.setSetting(dbMod.PUBLISH_MODE_KEY, "draft");
    const first = insertReadyDraft();
    await writeValidThumbnail(tmpDir, first.draftId);
    const { batch } = await batchMod.enqueuePublishBatch();
    dbMod.db().prepare("UPDATE publish_job_items SET status = 'submitting' WHERE job_id = ?").run(batch.id);
    dbMod.db().prepare("UPDATE jobs SET status = 'failed' WHERE id = ?").run(batch.id);
    const next = insertReadyDraft();
    await writeValidThumbnail(tmpDir, next.draftId);
    const plan = await batchMod.buildPublishPlan();
    assert.equal(plan.dailyLimitRemaining, batchMod.TISTORY_DRAFT_BOX_LIMIT - 1);
    assert.equal(plan.total, 1);
    assert.equal(plan.schedule[0].draftId, next.draftId);
  });
});

function insertReadyDraft(options: { body?: string } = {}) {
  const conn = dbMod.db();
  const topic = conn.prepare(
    "INSERT INTO topics (title, keyword, category, difficulty, status) VALUES (?, ?, ?, ?, 'ready')"
  ).run("테스트 키워드 실전 예약 발행 완전 가이드", "테스트 키워드", "AI", 1);
  const draft = conn.prepare(
    `INSERT INTO drafts
       (topic_id, title, body_md, tags, meta_description, selected_thumbnail_key, tistory_category)
     VALUES (?, ?, ?, ?, ?, ?, NULL)`
  ).run(
    topic.lastInsertRowid,
    "테스트 키워드 실전 예약 발행 완전 가이드",
    options.body ?? validBody(),
    "테스트,키워드,예약,가이드",
    "테스트 키워드 예약 발행 과정을 안전하고 정확하게 운영하기 위한 실전 설명을 단계별로 제공합니다.",
    "main"
  );
  return { topicId: Number(topic.lastInsertRowid), draftId: Number(draft.lastInsertRowid) };
}

function validBody() {
  const paragraph = "테스트 키워드를 활용한 예약 발행은 준비와 검증을 나누어 진행해야 안전합니다. 실제 운영에서 확인할 항목과 실패를 줄이는 방법을 구체적인 예시로 설명합니다.";
  return [
    paragraph,
    "- [ ] 첫 번째 확인",
    "- [ ] 두 번째 확인",
    ...[1, 2, 3, 4].flatMap((index) => [`## 단계 ${index}`, ...Array(6).fill(`${paragraph} ${paragraph}`)]),
  ].join("\n\n");
}
