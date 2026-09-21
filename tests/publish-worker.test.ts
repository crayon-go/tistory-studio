import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { writeValidThumbnail } from "./thumbnail-test-utils";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-publish-worker-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let jobs: typeof import("../src/lib/jobs");
let batchMod: typeof import("../src/lib/publish-batch");
let workerMod: typeof import("../src/lib/publish-worker");

before(async () => {
  dbMod = await import("../src/lib/db");
  jobs = await import("../src/lib/jobs");
  batchMod = await import("../src/lib/publish-batch");
  workerMod = await import("../src/lib/publish-worker");
});

beforeEach(() => {
  dbMod.db().exec("DELETE FROM publish_job_items; DELETE FROM jobs; DELETE FROM posts; DELETE FROM drafts; DELETE FROM topics; DELETE FROM settings;");
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("publish worker", () => {
  it("processes items serially and confirms the Stage 2 intent", async () => {
    insertReadyDraft();
    const context = await claimedContext();
    const events: string[] = [];
    const handler = makeHandler({
      async upload(params) {
        events.push("upload");
        params.onProgress?.("준비", 50);
        params.onSubmissionStart?.();
        events.push("fenced");
        return { url: "https://example.tistory.com/123", verifiedInList: true, verifiedScheduledAtText: "예약" };
      },
    });
    const result = await handler(context) as { scheduled: number };
    assert.deepEqual(events, ["upload", "fenced"]);
    assert.equal(result.scheduled, 1);
    const item = itemRow();
    assert.equal(item.status, "scheduled");
    assert.ok(item.post_id);
    assert.equal((dbMod.db().prepare("SELECT status FROM topics").get() as { status: string }).status, "scheduled");
  });

  it("aborts the whole batch before uploading when the account captcha flag is on", async () => {
    insertReadyDraft();
    const context = await claimedContext();
    let called = false;
    const handler = makeHandler({
      checkCaptcha: async () => ({ flagged: true, detail: "needCaptcha=true" }),
      upload: async () => {
        called = true;
        return {};
      },
    });
    await assert.rejects(() => handler(context), /캡차/);
    assert.equal(called, false);
    assert.equal(itemRow().status, "cancelled");
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) AS count FROM posts").get() as { count: number }).count, 0);
  });

  it("closes every item when the session cannot be prepared", async () => {
    insertReadyDraft();
    const context = await claimedContext();
    let called = false;
    const handler = makeHandler({
      ensureSession: async () => ({ ok: false, message: "카카오 2단계 인증이 필요합니다." }),
      upload: async () => { called = true; return {}; },
    });
    await assert.rejects(() => handler(context), /세션 준비 실패/);
    assert.equal(called, false);
    // pending으로 남으면 해당 초안이 다음 배치에서 영구히 제외된다(중복 방지 조건).
    assert.equal(itemRow().status, "cancelled");
    const plan = await batchMod.buildPublishPlan(new Date("2026-07-11T12:00:00+09:00"));
    assert.equal(plan.total, 1);
  });

  it("still uploads when the captcha flag check is inconclusive", async () => {
    insertReadyDraft();
    const context = await claimedContext();
    const handler = makeHandler({
      checkCaptcha: async () => ({ flagged: null, detail: "network error" }),
      upload: async (params) => {
        params.onSubmissionStart?.();
        return { url: "https://example.tistory.com/124", verifiedInList: true };
      },
    });
    const result = await handler(context) as { scheduled: number };
    assert.equal(result.scheduled, 1);
    assert.equal(itemRow().status, "scheduled");
  });

  it("records a pre-fence failure without creating a post", async () => {
    insertReadyDraft();
    const handler = makeHandler({ upload: async () => { throw new Error("selector missing"); } });
    await assert.rejects(async () => handler(await claimedContext()), /1개 발행 실패/);
    assert.equal(itemRow().status, "failed");
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) AS count FROM posts").get() as { count: number }).count, 0);
  });

  it("fails before upload when the planned thumbnail hash changes", async () => {
    insertReadyDraft();
    const context = await claimedContext();
    const draft = dbMod.db().prepare("SELECT id FROM drafts LIMIT 1").get() as { id: number };
    fs.appendFileSync(path.join(tmpDir, "thumbnails", String(draft.id), "main.jpg"), Buffer.from([1]));
    let called = false;
    const handler = makeHandler({
      upload: async () => {
        called = true;
        return {};
      },
    });
    await assert.rejects(() => handler(context), /1개 발행 실패/);
    assert.equal(called, false);
    assert.match(itemRow().error ?? "", /changed after publish planning/);
  });

  it("never retries a failure after the durable submission fence", async () => {
    insertReadyDraft();
    const handler = makeHandler({
      async upload(params) {
        params.onSubmissionStart?.();
        throw new Error("connection lost after click");
      },
    });
    await assert.rejects(async () => handler(await claimedContext()), /결과를 확인하지 못했습니다/);
    const item = itemRow();
    assert.equal(item.status, "uncertain");
    assert.ok(item.post_id);
    assert.match(item.error ?? "", /connection lost/);
  });

  it("returns a pre-fence item to pending on worker shutdown", async () => {
    insertReadyDraft();
    const controller = new AbortController();
    const context = await claimedContext(controller.signal);
    const handler = makeHandler({
      async upload(params) {
        controller.abort(new Error("SIGINT"));
        params.signal?.throwIfAborted();
        return {};
      },
    });
    await assert.rejects(() => handler(context), /SIGINT/);
    assert.equal(itemRow().status, "pending");
    assert.equal(itemRow().post_id, null);
  });

  it("lets a post-fence upload confirm before settling shutdown", async () => {
    insertReadyDraft();
    const controller = new AbortController();
    const context = await claimedContext(controller.signal);
    const handler = makeHandler({
      async upload(params) {
        params.onSubmissionStart?.();
        controller.abort(new Error("SIGINT after fence"));
        assert.equal(params.signal?.aborted, false);
        return { url: "https://example.tistory.com/456", verifiedInList: true };
      },
    });
    await assert.rejects(() => handler(context), /SIGINT after fence/);
    const item = itemRow();
    assert.equal(item.status, "scheduled");
    assert.ok(item.post_id);
  });

  it("saves to the Tistory draft box without publishing when publishMode is draft", async () => {
    dbMod.setSetting(dbMod.PUBLISH_MODE_KEY, "draft");
    insertReadyDraft();
    const context = await claimedContext();
    let uploaded = false;
    const handler = makeHandler({
      upload: async () => { uploaded = true; return {}; },
      saveDraft: async (params) => {
        params.onProgress?.("임시저장 클릭", 90);
        params.onSubmissionStart?.();
        assert.equal(itemRow().status, "submitting");
        assert.equal(itemRow().post_id, null);
        return { draftSequence: 77 };
      },
    });
    const result = await handler(context) as { scheduled: number };
    assert.equal(uploaded, false);
    assert.equal(result.scheduled, 1);
    const item = itemRow();
    // 임시저장은 발행이 아니므로 posts 행도, topic 전환도 없다. 사람의 발행을 기다린다.
    assert.equal(item.status, "scheduled");
    assert.equal(item.post_id, null);
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) AS count FROM posts").get() as { count: number }).count, 0);
    assert.equal((dbMod.db().prepare("SELECT status FROM topics").get() as { status: string }).status, "ready");
    const row = dbMod.db().prepare("SELECT mode, handoff_at FROM publish_job_items").get() as {
      mode: string; handoff_at: string | null;
    };
    assert.equal(row.mode, "draft");
    assert.equal(row.handoff_at, null);
    assert.equal(
      (dbMod.db().prepare("SELECT tistory_draft_sequence AS seq FROM drafts").get() as { seq: number | null }).seq,
      77
    );
    const handoffs = batchMod.listPublishHandoffs();
    assert.equal(handoffs.length, 1);
    assert.equal(handoffs[0].draftSequence, 77);
  });

  it("does not abort a draft-mode batch when the account captcha flag is on", async () => {
    dbMod.setSetting(dbMod.PUBLISH_MODE_KEY, "draft");
    insertReadyDraft();
    const context = await claimedContext();
    const handler = makeHandler({
      // 발행 경로만 막히는 플래그이므로 임시저장 배치는 그대로 진행돼야 한다.
      checkCaptcha: async () => ({ flagged: true, detail: "needCaptcha=true" }),
      saveDraft: async (params) => { params.onSubmissionStart?.(); return { draftSequence: 78 }; },
    });
    const result = await handler(context) as { scheduled: number };
    assert.equal(result.scheduled, 1);
    assert.equal(itemRow().status, "scheduled");
  });

  it("keeps a draft-mode item out of the next batch until the human handoff", async () => {
    dbMod.setSetting(dbMod.PUBLISH_MODE_KEY, "draft");
    insertReadyDraft();
    const handler = makeHandler({ saveDraft: async (params) => { params.onSubmissionStart?.(); return { draftSequence: 79 }; } });
    await handler(await claimedContext());
    // topic은 여전히 ready지만 임시저장함에 이미 글이 있으므로 다시 잡히면 중복이 된다.
    const plan = await batchMod.buildPublishPlan(new Date("2026-07-11T12:00:00+09:00"));
    assert.equal(plan.readyCount, 0);
    assert.equal(plan.total, 0);
  });

  it("settles a recovered submitting item as uncertain without invoking upload", async () => {
    insertReadyDraft();
    const first = await claimedContext();
    const item = dbMod.db().prepare("SELECT id, draft_id, topic_id, scheduled_at FROM publish_job_items").get() as {
      id: number; draft_id: number; topic_id: number; scheduled_at: string;
    };
    const post = dbMod.db().prepare(
      "INSERT INTO posts (draft_id, scheduled_at, published_at) VALUES (?, ?, NULL)"
    ).run(item.draft_id, item.scheduled_at);
    dbMod.db().prepare("UPDATE publish_job_items SET status = 'submitting', post_id = ? WHERE id = ?")
      .run(post.lastInsertRowid, item.id);
    let called = false;
    const handler = makeHandler({ upload: async () => { called = true; return {}; } });
    await assert.rejects(() => handler(first), /자동 재시도하지 않습니다/);
    assert.equal(called, false);
    assert.equal(itemRow().status, "uncertain");
  });

  it("does not retry an unknown draft save, including a subsequent worker invocation", async () => {
    dbMod.setSetting(dbMod.PUBLISH_MODE_KEY, "draft");
    insertReadyDraft();
    const context = await claimedContext();
    let calls = 0;
    const handler = makeHandler({ saveDraft: async (params) => {
      calls++;
      params.onSubmissionStart?.();
      throw new Error("draft response lost");
    } });
    await assert.rejects(() => handler(context), /임시저장 요청 후 결과/);
    assert.equal(itemRow().status, "uncertain");
    assert.equal(itemRow().post_id, null);
    await assert.rejects(() => handler(context), /자동 재시도하지 않습니다/);
    assert.equal(calls, 1);
    assert.equal((await batchMod.buildPublishPlan()).total, 0);
  });

  it("recovers a crashed draft submission without creating a post or re-uploading", async () => {
    dbMod.setSetting(dbMod.PUBLISH_MODE_KEY, "draft");
    insertReadyDraft();
    const context = await claimedContext();
    dbMod.db().prepare("UPDATE publish_job_items SET status = 'submitting'").run();
    const handler = makeHandler({ saveDraft: async () => { assert.fail("must not retry"); } });
    await assert.rejects(() => handler(context), /자동 재시도하지 않습니다/);
    assert.equal(itemRow().status, "uncertain");
    assert.equal(itemRow().post_id, null);
  });

  it("keeps a draft with an invalid success response uncertain", async () => {
    dbMod.setSetting(dbMod.PUBLISH_MODE_KEY, "draft");
    insertReadyDraft();
    const context = await claimedContext();
    const handler = makeHandler({ saveDraft: async (params) => { params.onSubmissionStart?.(); return {}; } });
    await assert.rejects(() => handler(context), /임시저장 번호/);
    assert.equal(itemRow().status, "uncertain");
  });

  it("does not treat a post-click draft captcha observation as proof of absence", async () => {
    const { TistoryPublishError } = await import("../src/lib/tistory-publish");
    dbMod.setSetting(dbMod.PUBLISH_MODE_KEY, "draft");
    insertReadyDraft();
    const context = await claimedContext();
    const handler = makeHandler({ saveDraft: async (params) => {
      params.onSubmissionStart?.();
      throw new TistoryPublishError("captcha after unknown response", "draft", null, true);
    } });
    await assert.rejects(() => handler(context), /임시저장 요청 후 결과/);
    assert.equal(itemRow().status, "uncertain");
  });

  it("does not persist a success sequence if the job lease is lost before confirmation", async () => {
    dbMod.setSetting(dbMod.PUBLISH_MODE_KEY, "draft");
    insertReadyDraft();
    const context = await claimedContext();
    const handler = makeHandler({ saveDraft: async (params) => {
      params.onSubmissionStart?.();
      dbMod.db().prepare("UPDATE jobs SET lease_token = 'new-owner' WHERE id = ?").run(context.job.id);
      return { draftSequence: 88 };
    } });
    await assert.rejects(() => handler(context), /임시저장 완료 상태/);
    assert.equal(itemRow().status, "uncertain");
    assert.equal((dbMod.db().prepare("SELECT tistory_draft_sequence FROM drafts").get() as { tistory_draft_sequence: number | null }).tistory_draft_sequence, null);
  });

  it("surfaces a crashed submission when stale-job recovery exhausts attempts", async () => {
    dbMod.setSetting(dbMod.PUBLISH_MODE_KEY, "draft");
    insertReadyDraft();
    const context = await claimedContext();
    dbMod.db().prepare("UPDATE publish_job_items SET status = 'submitting' WHERE job_id = ?").run(context.job.id);
    dbMod.db().prepare("UPDATE jobs SET max_attempts = attempts WHERE id = ?").run(context.job.id);
    jobs.recoverStaleJobs({ nowMs: Date.now() + 200_000, ids: [context.job.id] });
    assert.equal(jobs.getJob(context.job.id)?.status, "failed");
    const batch = batchMod.getActivePublishBatch();
    assert.equal(batch?.items[0].status, "uncertain");
    assert.equal(batch?.items[0].postId, null);
  });
});

// 세션·캡차 게이트는 항상 통과로 스텁(실제 네트워크 미사용).
// upload(자동 발행)와 saveDraft(임시저장)만 시나리오별로 주입한다.
function makeHandler(deps: Parameters<typeof workerMod.createPublishJobHandler>[0]) {
  return workerMod.createPublishJobHandler({
    ensureSession: async () => ({ ok: true, message: "stub" }),
    checkCaptcha: async () => ({ flagged: false, detail: "stub" }),
    saveDraft: async () => {
      throw new Error("saveDraft stub not provided");
    },
    ...deps,
  });
}

async function claimedContext(signal = new AbortController().signal) {
  const draft = dbMod.db().prepare("SELECT id FROM drafts LIMIT 1").get() as { id: number };
  await writeValidThumbnail(tmpDir, draft.id);
  const batch = (await batchMod.enqueuePublishBatch(new Date("2026-07-10T12:00:00+09:00"))).batch;
  const claim = jobs.claimJob({ id: batch.id, owner: "test", nowMs: Date.now() + 1, leaseMs: 100_000 });
  assert.ok(claim);
  return {
    job: claim,
    payload: JSON.parse(claim.payload ?? "null"),
    signal,
    heartbeat: () => true,
    progress: () => true,
  };
}

function itemRow() {
  return dbMod.db().prepare("SELECT status, post_id, error FROM publish_job_items").get() as {
    status: string; post_id: number | null; error: string | null;
  };
}

function insertReadyDraft() {
  const conn = dbMod.db();
  const topic = conn.prepare(
    "INSERT INTO topics (title, keyword, category, difficulty, status) VALUES (?, ?, 'AI', 1, 'ready')"
  ).run("테스트 키워드 실전 예약 발행 완전 가이드", "테스트 키워드");
  conn.prepare(
    `INSERT INTO drafts
       (topic_id, title, body_md, tags, meta_description, selected_thumbnail_key, tistory_category)
     VALUES (?, ?, ?, '테스트,키워드,예약,가이드', ?, 'main', 'AI')`
  ).run(
    topic.lastInsertRowid,
    "테스트 키워드 실전 예약 발행 완전 가이드",
    validBody(),
    "테스트 키워드 예약 발행 과정을 안전하고 정확하게 운영하기 위한 실전 설명을 단계별로 제공합니다."
  );
}

function validBody() {
  const paragraph = "테스트 키워드를 활용한 예약 발행은 준비와 검증을 나누어 진행해야 안전합니다. 실제 운영에서 확인할 항목과 실패를 줄이는 방법을 구체적인 예시로 설명합니다.";
  return [paragraph, "- [ ] 확인 A", "- [ ] 확인 B", ...[1, 2, 3, 4].flatMap((i) => [`## 단계 ${i}`, ...Array(6).fill(`${paragraph} ${paragraph}`)])].join("\n\n");
}
