import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { migrateDatabase } from "../src/lib/db";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function legacyDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-migration-"));
  tempDirs.push(dir);
  const conn = new Database(path.join(dir, "legacy.db"));
  conn.pragma("foreign_keys = ON");
  conn.exec(`
    CREATE TABLE topics (
      id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, keyword TEXT,
      category TEXT NOT NULL, difficulty INTEGER DEFAULT 1, status TEXT NOT NULL DEFAULT 'queued',
      sort_order INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
      title TEXT, body_md TEXT, tags TEXT, meta_description TEXT,
      tistory_category TEXT, generated_at TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
      tistory_url TEXT, published_at TEXT DEFAULT CURRENT_TIMESTAMP,
      scheduled_at TEXT, created_at TEXT, scheduled_verified INTEGER DEFAULT 0,
      schedule_verification_detail TEXT
    );
    CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT DEFAULT CURRENT_TIMESTAMP);
  `);
  return conn;
}

describe("stage 2 database migration", () => {
  it("preserves legacy rows and installs lifecycle constraints idempotently", () => {
    const conn = legacyDb();
    conn.exec(`
      INSERT INTO topics (id, title, category, status) VALUES (1, 'topic', 'AI', 'scheduled');
      INSERT INTO drafts (id, topic_id, title) VALUES (1, 1, 'draft');
      INSERT INTO posts (id, draft_id, scheduled_at, published_at) VALUES (1, 1, '2026-07-11', NULL);
    `);

    migrateDatabase(conn);
    migrateDatabase(conn);

    const draft = conn.prepare("SELECT revision FROM drafts WHERE id = 1").get() as { revision: number };
    const topic = conn.prepare("SELECT has_post_history FROM topics WHERE id = 1").get() as { has_post_history: number };
    const migration = conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE id = '001_stage2_content_integrity'").get() as { count: number };
    assert.equal(draft.revision, 0);
    assert.equal(topic.has_post_history, 1);
    assert.equal(migration.count, 1);
    assert.throws(() => conn.prepare("INSERT INTO drafts (topic_id) VALUES (1)").run());
    assert.throws(() => conn.prepare("INSERT INTO posts (draft_id) VALUES (1)").run());

    conn.prepare("UPDATE posts SET cancelled_at = datetime('now') WHERE id = 1").run();
    assert.doesNotThrow(() => conn.prepare("INSERT INTO posts (draft_id) VALUES (1)").run());
    assert.deepEqual(conn.pragma("foreign_key_check"), []);
    conn.close();
  });

  it("rolls back instead of guessing how to merge duplicate drafts", () => {
    const conn = legacyDb();
    conn.exec(`
      INSERT INTO topics (id, title, category) VALUES (1, 'topic', 'AI');
      INSERT INTO drafts (id, topic_id, title) VALUES (1, 1, 'first'), (2, 1, 'second');
    `);

    assert.throws(() => migrateDatabase(conn), /중복 초안/);
    const columns = conn.pragma("table_info(drafts)") as { name: string }[];
    assert.equal(columns.some((column) => column.name === "revision"), false);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM drafts").get() as { count: number }).count, 2);
    conn.close();
  });

  it("rolls back when a draft has multiple active post records", () => {
    const conn = legacyDb();
    conn.exec(`
      INSERT INTO topics (id, title, category) VALUES (1, 'topic', 'AI');
      INSERT INTO drafts (id, topic_id, title) VALUES (1, 1, 'draft');
      INSERT INTO posts (id, draft_id) VALUES (1, 1), (2, 1);
    `);

    assert.throws(() => migrateDatabase(conn), /활성 게시 기록 중복/);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM posts").get() as { count: number }).count, 2);
    conn.close();
  });
});

describe("durable jobs migration", () => {
  it("preserves legacy job history and installs queue indexes idempotently", () => {
    const conn = legacyDb();
    conn.exec(`
      CREATE TABLE jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        payload TEXT,
        result TEXT,
        error TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO jobs (id, type, status, payload, result, error)
      VALUES
        (1, 'draft', 'succeeded', '{"topicId":1}', '{"draftId":1}', NULL),
        (2, 'draft', 'failed', '{"topicId":2}', NULL, 'legacy error'),
        (3, 'publish.run', 'running', NULL, NULL, NULL);
    `);

    migrateDatabase(conn);
    migrateDatabase(conn);

    const migration = conn
      .prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE id = '002_durable_jobs'")
      .get() as { count: number };
    assert.equal(migration.count, 1);
    const rows = conn
      .prepare("SELECT id, status, payload, result, error, queue_version FROM jobs ORDER BY id")
      .all();
    assert.deepEqual(rows, [
      { id: 1, status: "succeeded", payload: '{"topicId":1}', result: '{"draftId":1}', error: null, queue_version: 0 },
      { id: 2, status: "failed", payload: '{"topicId":2}', result: null, error: "legacy error", queue_version: 0 },
      { id: 3, status: "running", payload: null, result: null, error: null, queue_version: 0 },
    ]);
    const indexes = conn.pragma("index_list(jobs)") as { name: string }[];
    assert.equal(indexes.some((index) => index.name === "idx_jobs_active_idempotency"), true);
    assert.equal(indexes.some((index) => index.name === "idx_jobs_claim"), true);
    assert.equal(indexes.some((index) => index.name === "idx_jobs_expired_lease"), true);

    conn.prepare(
      `INSERT INTO jobs (type, status, queue_version, idempotency_key, available_at_ms)
       VALUES ('draft', 'pending', 1, 'active', 0)`
    ).run();
    assert.throws(() => conn.prepare(
      `INSERT INTO jobs (type, status, queue_version, idempotency_key, available_at_ms)
       VALUES ('draft', 'running', 1, 'active', 0)`
    ).run());
    conn.prepare("UPDATE jobs SET status = 'failed' WHERE queue_version = 1").run();
    assert.doesNotThrow(() => conn.prepare(
      `INSERT INTO jobs (type, status, queue_version, idempotency_key, available_at_ms)
       VALUES ('draft', 'pending', 1, 'active', 0)`
    ).run());
    conn.close();
  });
});

describe("publish job items migration", () => {
  it("installs ordered item constraints and active-draft fencing idempotently", () => {
    const conn = legacyDb();
    migrateDatabase(conn);
    migrateDatabase(conn);
    const migration = conn
      .prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE id = '003_publish_job_items'")
      .get() as { count: number };
    assert.equal(migration.count, 1);

    conn.exec(`
      INSERT INTO topics (id, title, category, status) VALUES (1, 'topic', 'AI', 'ready');
      INSERT INTO drafts (id, topic_id, title) VALUES (1, 1, 'draft');
      INSERT INTO jobs (id, type, status, queue_version, available_at_ms)
      VALUES (1, 'publish.run', 'pending', 1, 0), (2, 'publish.run', 'pending', 1, 0);
      INSERT INTO publish_job_items
        (job_id, position, draft_id, topic_id, title, category, scheduled_at, payload)
      VALUES (1, 0, 1, 1, 'draft', 'AI', '2026-07-11T09:00:00.000Z', '{}');
    `);
    assert.throws(() => conn.prepare(
      `INSERT INTO publish_job_items
        (job_id, position, draft_id, topic_id, title, category, scheduled_at, payload)
       VALUES (2, 0, 1, 1, 'draft', 'AI', '2026-07-12T09:00:00.000Z', '{}')`
    ).run());
    conn.prepare("UPDATE publish_job_items SET status = 'failed' WHERE job_id = 1").run();
    assert.doesNotThrow(() => conn.prepare(
      `INSERT INTO publish_job_items
        (job_id, position, draft_id, topic_id, title, category, scheduled_at, payload)
       VALUES (2, 0, 1, 1, 'draft', 'AI', '2026-07-12T09:00:00.000Z', '{}')`
    ).run());
    assert.throws(() => conn.prepare("UPDATE publish_job_items SET status = 'invalid' WHERE job_id = 2").run());
    assert.throws(() => conn.prepare("UPDATE publish_job_items SET progress = 101 WHERE job_id = 2").run());
    conn.close();
  });
});

describe("publish item resolution migration", () => {
  it("adds ordered audit columns, validation, and unresolved lookup index idempotently", () => {
    const conn = legacyDb();
    migrateDatabase(conn);
    migrateDatabase(conn);
    const migration = conn.prepare(
      "SELECT COUNT(*) AS count FROM schema_migrations WHERE id = '004_publish_item_resolution'"
    ).get() as { count: number };
    assert.equal(migration.count, 1);
    const columns = conn.pragma("table_info(publish_job_items)") as { name: string }[];
    for (const name of ["resolution_outcome", "resolution_note", "resolved_at", "resolved_by"]) {
      assert.equal(columns.some((column) => column.name === name), true);
    }
    const indexes = conn.pragma("index_list(publish_job_items)") as { name: string }[];
    assert.equal(indexes.some((index) => index.name === "idx_publish_job_items_unresolved_uncertain"), true);
    conn.exec(`
      INSERT INTO topics (id, title, category) VALUES (1, 'topic', 'AI');
      INSERT INTO drafts (id, topic_id) VALUES (1, 1);
      INSERT INTO jobs (id, type, status, queue_version) VALUES (1, 'publish.run', 'failed', 1);
    `);
    assert.throws(() => conn.prepare(
      "INSERT INTO publish_job_items (job_id, position, draft_id, topic_id, title, category, scheduled_at, payload, resolution_outcome) VALUES (1, 0, 1, 1, 'x', 'x', '2026-01-01', '{}', 'invalid')"
    ).run());
    conn.close();
  });
});

describe("rewrite jobs and resources migration", () => {
  it("installs resource and apply audit constraints idempotently", () => {
    const conn = legacyDb();
    conn.exec(`
      CREATE TABLE jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', payload TEXT, result TEXT, error TEXT,
        queue_version INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO jobs (type, status, queue_version) VALUES ('publish.run', 'pending', 1);
    `);
    migrateDatabase(conn);
    migrateDatabase(conn);
    const migration = conn.prepare(
      "SELECT COUNT(*) AS count FROM schema_migrations WHERE id = '005_rewrite_jobs_and_resources'"
    ).get() as { count: number };
    assert.equal(migration.count, 1);
    assert.equal((conn.prepare("SELECT resource_key FROM jobs WHERE type = 'publish.run'").get() as { resource_key: string }).resource_key, "tistory.write");
    const tables = conn.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('job_resource_leases','rewrite_apply_attempts') ORDER BY name"
    ).all() as { name: string }[];
    assert.deepEqual(tables.map((row) => row.name), ["job_resource_leases", "rewrite_apply_attempts"]);
    assert.throws(() => conn.prepare(
      `INSERT INTO rewrite_apply_attempts
         (page, post_id, suggestion_revision, suggested_title, state)
       VALUES ('https://example.test/1', 1, 1, 'title', 'invalid')`
    ).run());
    conn.close();
  });
});

describe("content safety migration", () => {
  it("adds a per-revision provenance ledger without auditing legacy drafts", () => {
    const conn = legacyDb();
    conn.exec(`
      INSERT INTO topics (id, title, category) VALUES (1, 'legacy topic', 'AI');
      INSERT INTO drafts (id, topic_id, title) VALUES (1, 1, 'legacy draft');
    `);
    migrateDatabase(conn);
    migrateDatabase(conn);

    const migration = conn.prepare(
      "SELECT COUNT(*) AS count FROM schema_migrations WHERE id = '006_content_safety_audits'"
    ).get() as { count: number };
    assert.equal(migration.count, 1);
    assert.equal(
      (conn.prepare("SELECT COUNT(*) AS count FROM draft_content_audits").get() as { count: number }).count,
      0
    );
    conn.prepare(
      `INSERT INTO draft_content_audits
         (draft_id, draft_revision, policy_version, model_id, generated_at,
          evidence_bundle, collection_errors, claim_audit)
       VALUES (1, 0, 'v1', 'model', '2026-07-12', '{}', '[]', '{}')`
    ).run();
    assert.throws(() => conn.prepare(
      `INSERT INTO draft_content_audits
         (draft_id, draft_revision, policy_version, model_id, generated_at,
          evidence_bundle, collection_errors, claim_audit)
       VALUES (1, 0, 'v1', 'model', '2026-07-12', '{}', '[]', '{}')`
    ).run());
    conn.close();
  });
});

describe("content repair migration", () => {
  it("adds quality state, repair receipts, and aggregate stats without changing legacy state", () => {
    const conn = legacyDb();
    conn.exec("INSERT INTO topics (id, title, category) VALUES (1, 'legacy', 'AI'); INSERT INTO drafts (id, topic_id) VALUES (1, 1);");
    migrateDatabase(conn);
    migrateDatabase(conn);
    const migration = conn.prepare("SELECT COUNT(*) count FROM schema_migrations WHERE id = '008_content_repair_loop'").get() as { count: number };
    assert.equal(migration.count, 1);
    const draft = conn.prepare("SELECT quality_state, quality_reasons FROM drafts WHERE id = 1").get();
    assert.deepEqual(draft, { quality_state: null, quality_reasons: null });
    const tables = conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('draft_repair_attempts','content_repair_stats') ORDER BY name").all() as { name: string }[];
    assert.deepEqual(tables.map((row) => row.name), ["content_repair_stats", "draft_repair_attempts"]);
    conn.close();
  });
});

describe("topic strategy metadata migration", () => {
  it("adds provenance and freshness columns idempotently", () => {
    const conn = legacyDb();
    migrateDatabase(conn);
    migrateDatabase(conn);
    const migration = conn.prepare(
      "SELECT COUNT(*) AS count FROM schema_migrations WHERE id = '007_topic_strategy_metadata'"
    ).get() as { count: number };
    assert.equal(migration.count, 1);
    const columns = conn.pragma("table_info(topics)") as { name: string }[];
    for (const name of [
      "opportunity_id", "reader_problem", "search_intent", "why_now",
      "freshness_class", "expires_at", "evidence_required", "semantic_identity",
      "cannibalization_warning",
    ]) {
      assert.equal(columns.some((column) => column.name === name), true);
    }
    conn.close();
  });
});

describe("independent editorial review migration", () => {
  it("adds immutable review, repair receipt, stats, and rollout marker without opting in legacy drafts", () => {
    const conn = legacyDb();
    conn.exec("INSERT INTO topics (id, title, category) VALUES (1, 'legacy', 'AI'); INSERT INTO drafts (id, topic_id) VALUES (1, 1);");
    migrateDatabase(conn);
    migrateDatabase(conn);
    const migration = conn.prepare("SELECT COUNT(*) count FROM schema_migrations WHERE id = '009_independent_editorial_review'").get() as { count: number };
    assert.equal(migration.count, 1);
    assert.equal((conn.prepare("SELECT editorial_policy_version FROM drafts WHERE id = 1").get() as { editorial_policy_version: string | null }).editorial_policy_version, null);
    const tables = conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('draft_editorial_reviews','editorial_repair_receipts','editorial_feedback_stats') ORDER BY name").all() as { name: string }[];
    assert.deepEqual(tables.map((row) => row.name), ["draft_editorial_reviews", "editorial_feedback_stats", "editorial_repair_receipts"]);
    conn.close();
  });
});
