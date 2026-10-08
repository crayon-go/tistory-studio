import Database from "better-sqlite3";
import os from "node:os";
import fs from "node:fs";
import { assertTestDataDir } from "./test-data-guard";
import { runtimeJoin, runtimeResolve } from "./runtime-path";

// DB는 프로젝트 트리 밖에 둔다. WAL 파일이 트랜잭션마다 갱신되면
// Next dev의 file watcher가 무한 리컴파일 루프에 빠져 CPU/메모리가 폭주함.
const DB_DIR = process.env.TISTORY_DATA_DIR
  ? runtimeResolve(process.env.TISTORY_DATA_DIR)
  : runtimeJoin(os.homedir(), ".tistory-studio");
const DB_PATH = runtimeJoin(DB_DIR, "studio.db");

assertTestDataDir(DB_DIR);
if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });

let _db: Database.Database | null = null;

export function db(): Database.Database {
  assertTestDataDir(DB_DIR);
  if (_db) return _db;
  _db = new Database(DB_PATH);
  _db.pragma("journal_mode = WAL");
  _db.pragma("foreign_keys = ON");
  migrateDatabase(_db);
  return _db;
}

export function dataDir(): string {
  assertTestDataDir(DB_DIR);
  return DB_DIR;
}

export function dbPath(): string {
  assertTestDataDir(DB_DIR);
  return DB_PATH;
}

export function closeDb() {
  if (!_db) return;
  _db.close();
  _db = null;
}

export function migrateDatabase(d: Database.Database) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS topics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      keyword TEXT,
      category TEXT NOT NULL,
      difficulty INTEGER DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'queued',
      has_post_history INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
      title TEXT,
      body_md TEXT,
      tags TEXT,
      meta_description TEXT,
      tistory_category TEXT,
      generated_at TEXT,
      revision INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
      tistory_url TEXT,
      cancelled_at TEXT,
      published_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS draft_thumbnails (
      draft_id INTEGER PRIMARY KEY REFERENCES drafts(id) ON DELETE CASCADE,
      payload TEXT NOT NULL,
      generated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS gsc_tokens (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      access_token TEXT,
      refresh_token TEXT,
      expiry_date INTEGER,
      scope TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS gsc_daily_cache (
      cache_key TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      fetched_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS url_titles (
      url TEXT PRIMARY KEY,
      title TEXT,
      fetched_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    -- 블로그에 실제로 공개된 글 전체 (사이트맵 기준). topics/posts에는 이 도구 도입 전
    -- 글이 없어서, 중복 판정·내부 링크가 블로그의 대부분을 모른 채 돌았다.
    CREATE TABLE IF NOT EXISTS blog_posts (
      url TEXT PRIMARY KEY,
      title TEXT,
      category TEXT,
      tags TEXT,
      published_at TEXT,
      body_chars INTEGER,
      fetched_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_topics_status ON topics(status);
    CREATE INDEX IF NOT EXISTS idx_topics_status_sort ON topics(status, sort_order, id);
    CREATE INDEX IF NOT EXISTS idx_drafts_topic ON drafts(topic_id);
    CREATE INDEX IF NOT EXISTS idx_posts_tistory_url ON posts(tistory_url);
  `);

  addColumnIfMissing(d, "drafts", "selected_thumbnail_key", "TEXT");
  addColumnIfMissing(d, "drafts", "auto_saved_at", "TEXT");
  addColumnIfMissing(d, "topics", "opportunity_type", "TEXT");
  addColumnIfMissing(d, "topics", "opportunity_score", "INTEGER");
  addColumnIfMissing(d, "topics", "opportunity_signals", "TEXT");
  addColumnIfMissing(d, "topics", "competition_score", "INTEGER");
  addColumnIfMissing(d, "topics", "competition_difficulty", "TEXT");
  addColumnIfMissing(d, "topics", "recommendation_reason", "TEXT");
  // 예약 발행 일시 (ISO 문자열). 티스토리 네이티브 예약발행에 등록된 시각.
  addColumnIfMissing(d, "posts", "scheduled_at", "TEXT");
  addColumnIfMissing(d, "posts", "created_at", "TEXT");
  addColumnIfMissing(d, "posts", "scheduled_verified", "INTEGER DEFAULT 0");
  addColumnIfMissing(d, "posts", "schedule_verification_detail", "TEXT");
  d.exec("UPDATE posts SET created_at = published_at WHERE created_at IS NULL");
  d.exec(`
    CREATE TABLE IF NOT EXISTS draft_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
      title TEXT,
      body_md TEXT,
      tags TEXT,
      meta_description TEXT,
      tistory_category TEXT,
      saved_at TEXT DEFAULT CURRENT_TIMESTAMP,
      source TEXT DEFAULT 'auto',
      draft_revision INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_draft_versions_draft_saved ON draft_versions(draft_id, saved_at DESC);

    CREATE TABLE IF NOT EXISTS publish_failures (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
      topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
      scheduled_at TEXT,
      failure_type TEXT DEFAULT 'unknown',
      diagnostics_dir TEXT,
      error TEXT NOT NULL,
      failed_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_publish_failures_draft_failed ON publish_failures(draft_id, failed_at DESC);

    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      payload TEXT,
      result TEXT,
      error TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_status_type ON jobs(status, type, id);

    CREATE TABLE IF NOT EXISTS usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      feature TEXT NOT NULL,
      model TEXT,
      topic_id INTEGER,
      draft_id INTEGER,
      input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0,
      cache_read_tokens INTEGER DEFAULT 0,
      cache_create_tokens INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_usage_events_created ON usage_events(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_usage_events_draft ON usage_events(draft_id);

    CREATE TABLE IF NOT EXISTS content_refresh_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      page TEXT NOT NULL UNIQUE,
      clicks INTEGER DEFAULT 0,
      impressions INTEGER DEFAULT 0,
      ctr REAL DEFAULT 0,
      position REAL DEFAULT 0,
      reasons TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_content_refresh_tasks_status ON content_refresh_tasks(status, updated_at DESC);

    -- 양방향 내부 링크: '옛 글(source) → 새 글(target)' 백링크 삽입 이력.
    -- 같은 (source,target)을 두 번 삽입하지 않도록 추적하고, 실패/성공 상태를 남긴다.
    CREATE TABLE IF NOT EXISTS internal_backlinks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_url TEXT NOT NULL,   -- 링크가 삽입될 옛 글
      target_url TEXT NOT NULL,   -- 링크가 가리킬 새 글
      anchor_text TEXT,
      status TEXT NOT NULL DEFAULT 'pending', -- pending | done | failed | skipped
      result TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(source_url, target_url)
    );
    CREATE INDEX IF NOT EXISTS idx_internal_backlinks_status ON internal_backlinks(status, updated_at DESC);

    -- 리라이트 작업(content_refresh_tasks)은 사용자가 삭제하면 사라지지만,
    -- '이 글을 몇 번 업데이트했고, 업데이트 직전 CTR이 얼마였는지'는 영구 보존해야
    -- 'GSC 리프레시 큐'에서 1회 완료 표시·CTR 상승/하락 비교를 계속 보여줄 수 있다.
    CREATE TABLE IF NOT EXISTS content_refresh_history (
      page TEXT PRIMARY KEY,
      baseline_ctr REAL,           -- 업데이트 직전(큐 등록 시점) CTR
      baseline_impressions INTEGER DEFAULT 0,
      baseline_position REAL DEFAULT 0,
      completed_count INTEGER DEFAULT 0,  -- 자동 수정(apply) 성공 누적 횟수
      last_completed_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS strategy_measurements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
      topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
      tistory_url TEXT,
      measure_day INTEGER NOT NULL,
      due_at TEXT NOT NULL,
      measured_at TEXT,
      clicks INTEGER,
      impressions INTEGER,
      ctr REAL,
      position REAL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(post_id, measure_day)
    );
    CREATE INDEX IF NOT EXISTS idx_strategy_measurements_due ON strategy_measurements(status, due_at);

    CREATE TABLE IF NOT EXISTS content_experiments (
      topic_id INTEGER PRIMARY KEY REFERENCES topics(id) ON DELETE CASCADE,
      draft_id INTEGER REFERENCES drafts(id) ON DELETE SET NULL,
      post_id INTEGER REFERENCES posts(id) ON DELETE SET NULL,
      title TEXT,
      status TEXT,
      opportunity_type TEXT,
      opportunity_score INTEGER,
      opportunity_signals TEXT,
      competition_difficulty TEXT,
      thumbnail_concept TEXT,
      body_len INTEGER DEFAULT 0,
      h2_count INTEGER DEFAULT 0,
      tag_count INTEGER DEFAULT 0,
      scheduled_at TEXT,
      published_at TEXT,
      clicks_7d INTEGER,
      impressions_7d INTEGER,
      ctr_7d REAL,
      position_7d REAL,
      clicks_21d INTEGER,
      impressions_21d INTEGER,
      ctr_21d REAL,
      position_21d REAL,
      clicks_60d INTEGER,
      impressions_60d INTEGER,
      ctr_60d REAL,
      position_60d REAL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_content_experiments_status ON content_experiments(status, updated_at DESC);
  `);
  // 리라이트 효과 측정: apply 후 일정 기간이 지나면 GSC를 재조회해
  // baseline 대비 실제 CTR/순위 변화를 기록한다 (fire-and-forget → 닫힌 루프).
  addColumnIfMissing(d, "content_refresh_history", "measure_due_at", "TEXT");   // 측정 예정 시각(+21일)
  addColumnIfMissing(d, "content_refresh_history", "measured_at", "TEXT");      // 실제 측정 완료 시각
  addColumnIfMissing(d, "content_refresh_history", "measured_ctr", "REAL");     // 측정 시점 CTR
  addColumnIfMissing(d, "content_refresh_history", "measured_impressions", "INTEGER");
  addColumnIfMissing(d, "content_refresh_history", "measured_position", "REAL");
  addColumnIfMissing(d, "publish_failures", "failure_type", "TEXT DEFAULT 'unknown'");
  addColumnIfMissing(d, "publish_failures", "diagnostics_dir", "TEXT");
  // 리라이트 후보: LLM이 생성한 제목·메타·도입부 개선안 + 자동 수정 결과 저장.
  addColumnIfMissing(d, "content_refresh_tasks", "suggested_title", "TEXT");
  addColumnIfMissing(d, "content_refresh_tasks", "suggested_meta", "TEXT");
  addColumnIfMissing(d, "content_refresh_tasks", "suggested_intro", "TEXT");
  addColumnIfMissing(d, "content_refresh_tasks", "applied_at", "TEXT");
  addColumnIfMissing(d, "content_refresh_tasks", "apply_result", "TEXT");
  d.prepare(
    `INSERT OR IGNORE INTO schema_migrations (id, applied_at)
     VALUES ('000_inline_schema_baseline', datetime('now'))`
  ).run();
  runStage2IntegrityMigration(d);
  runDurableJobsMigration(d);
  runPublishJobItemsMigration(d);
  runPublishItemResolutionMigration(d);
  runRewriteJobsMigration(d);
  runContentSafetyMigration(d);
  runTopicStrategyMetadataMigration(d);
  runContentRepairMigration(d);
  runEditorialReviewMigration(d);
  runDraftHandoffMigration(d);
  runItemClearedMigration(d);
  runHarvestExperimentMigration(d);
  runDeletedRemoteEffectsMigration(d);
}

const STAGE2_MIGRATION_ID = "001_stage2_content_integrity";

function runStage2IntegrityMigration(d: Database.Database) {
  const applied = d
    .prepare("SELECT 1 FROM schema_migrations WHERE id = ?")
    .get(STAGE2_MIGRATION_ID);
  if (applied) return;

  d.transaction(() => {
    addColumnIfMissing(d, "drafts", "revision", "INTEGER NOT NULL DEFAULT 0");
    addColumnIfMissing(d, "posts", "cancelled_at", "TEXT");
    addColumnIfMissing(d, "topics", "has_post_history", "INTEGER NOT NULL DEFAULT 0");
    addColumnIfMissing(d, "draft_versions", "draft_revision", "INTEGER");

    const duplicateDrafts = d
      .prepare(
        `SELECT topic_id, GROUP_CONCAT(id) AS draft_ids
         FROM drafts GROUP BY topic_id HAVING COUNT(*) > 1`
      )
      .all() as { topic_id: number; draft_ids: string }[];
    if (duplicateDrafts.length > 0) {
      throw new Error(
        `마이그레이션 중단: 토픽별 중복 초안 ${JSON.stringify(duplicateDrafts)}`
      );
    }

    const duplicateActivePosts = d
      .prepare(
        `SELECT draft_id, GROUP_CONCAT(id) AS post_ids
         FROM posts WHERE cancelled_at IS NULL
         GROUP BY draft_id HAVING COUNT(*) > 1`
      )
      .all() as { draft_id: number; post_ids: string }[];
    if (duplicateActivePosts.length > 0) {
      throw new Error(
        `마이그레이션 중단: 초안별 활성 게시 기록 중복 ${JSON.stringify(duplicateActivePosts)}`
      );
    }

    d.exec(`
      UPDATE topics
      SET has_post_history = 1
      WHERE EXISTS (
        SELECT 1 FROM drafts d2
        JOIN posts p ON p.draft_id = d2.id
        WHERE d2.topic_id = topics.id
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_drafts_topic_unique ON drafts(topic_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_posts_active_draft_unique
        ON posts(draft_id) WHERE cancelled_at IS NULL;
    `);
    d.prepare(
      "INSERT INTO schema_migrations (id, applied_at) VALUES (?, datetime('now'))"
    ).run(STAGE2_MIGRATION_ID);
  })();
}

const DURABLE_JOBS_MIGRATION_ID = "002_durable_jobs";

function runDurableJobsMigration(d: Database.Database) {
  const applied = d
    .prepare("SELECT 1 FROM schema_migrations WHERE id = ?")
    .get(DURABLE_JOBS_MIGRATION_ID);
  if (applied) return;

  d.transaction(() => {
    // queue_version keeps historical jobs out of the durable worker.
    addColumnIfMissing(d, "jobs", "queue_version", "INTEGER NOT NULL DEFAULT 0");
    addColumnIfMissing(d, "jobs", "idempotency_key", "TEXT");
    addColumnIfMissing(d, "jobs", "available_at_ms", "INTEGER");
    addColumnIfMissing(d, "jobs", "attempts", "INTEGER NOT NULL DEFAULT 0");
    addColumnIfMissing(d, "jobs", "max_attempts", "INTEGER NOT NULL DEFAULT 1");
    addColumnIfMissing(d, "jobs", "lease_owner", "TEXT");
    addColumnIfMissing(d, "jobs", "lease_token", "TEXT");
    addColumnIfMissing(d, "jobs", "lease_expires_at_ms", "INTEGER");
    addColumnIfMissing(d, "jobs", "heartbeat_at_ms", "INTEGER");
    addColumnIfMissing(d, "jobs", "progress", "TEXT");
    addColumnIfMissing(d, "jobs", "cancel_requested_at_ms", "INTEGER");
    addColumnIfMissing(d, "jobs", "started_at_ms", "INTEGER");
    addColumnIfMissing(d, "jobs", "finished_at_ms", "INTEGER");
    addColumnIfMissing(d, "jobs", "retry_of_id", "INTEGER");

    d.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_active_idempotency
        ON jobs(type, idempotency_key)
        WHERE queue_version = 1
          AND idempotency_key IS NOT NULL
          AND status IN ('pending', 'running');
      CREATE INDEX IF NOT EXISTS idx_jobs_claim
        ON jobs(status, available_at_ms, id)
        WHERE queue_version = 1;
      CREATE INDEX IF NOT EXISTS idx_jobs_expired_lease
        ON jobs(status, lease_expires_at_ms)
        WHERE queue_version = 1 AND status = 'running';
    `);
    d.prepare(
      "INSERT INTO schema_migrations (id, applied_at) VALUES (?, datetime('now'))"
    ).run(DURABLE_JOBS_MIGRATION_ID);
  })();
}

const PUBLISH_JOB_ITEMS_MIGRATION_ID = "003_publish_job_items";

function runPublishJobItemsMigration(d: Database.Database) {
  const applied = d
    .prepare("SELECT 1 FROM schema_migrations WHERE id = ?")
    .get(PUBLISH_JOB_ITEMS_MIGRATION_ID);
  if (applied) return;

  d.transaction(() => {
    d.exec(`
      CREATE TABLE publish_job_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
        topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        category TEXT NOT NULL,
        scheduled_at TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'running', 'submitting', 'scheduled', 'failed', 'cancelled', 'uncertain')),
        step TEXT,
        progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
        post_id INTEGER REFERENCES posts(id) ON DELETE SET NULL,
        tistory_url TEXT,
        diagnostics_dir TEXT,
        error TEXT,
        started_at TEXT,
        finished_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(job_id, position),
        UNIQUE(job_id, draft_id)
      );
      CREATE INDEX idx_publish_job_items_job_position
        ON publish_job_items(job_id, position);
      CREATE UNIQUE INDEX idx_publish_job_items_active_draft
        ON publish_job_items(draft_id)
        WHERE status IN ('pending', 'running', 'submitting', 'uncertain');
    `);
    d.prepare(
      "INSERT INTO schema_migrations (id, applied_at) VALUES (?, datetime('now'))"
    ).run(PUBLISH_JOB_ITEMS_MIGRATION_ID);
  })();
}

const PUBLISH_ITEM_RESOLUTION_MIGRATION_ID = "004_publish_item_resolution";

function runPublishItemResolutionMigration(d: Database.Database) {
  const applied = d
    .prepare("SELECT 1 FROM schema_migrations WHERE id = ?")
    .get(PUBLISH_ITEM_RESOLUTION_MIGRATION_ID);
  if (applied) return;

  d.transaction(() => {
    addColumnIfMissing(
      d,
      "publish_job_items",
      "resolution_outcome",
      "TEXT CHECK (resolution_outcome IS NULL OR resolution_outcome IN ('confirmed_scheduled', 'confirmed_absent'))"
    );
    addColumnIfMissing(d, "publish_job_items", "resolution_note", "TEXT");
    addColumnIfMissing(d, "publish_job_items", "resolved_at", "TEXT");
    addColumnIfMissing(d, "publish_job_items", "resolved_by", "TEXT");
    d.exec(`
      CREATE INDEX IF NOT EXISTS idx_publish_job_items_unresolved_uncertain
        ON publish_job_items(status, updated_at)
        WHERE status = 'uncertain' AND resolution_outcome IS NULL;
    `);
    d.prepare(
      "INSERT INTO schema_migrations (id, applied_at) VALUES (?, datetime('now'))"
    ).run(PUBLISH_ITEM_RESOLUTION_MIGRATION_ID);
  })();
}

const REWRITE_JOBS_MIGRATION_ID = "005_rewrite_jobs_and_resources";

function runRewriteJobsMigration(d: Database.Database) {
  const applied = d
    .prepare("SELECT 1 FROM schema_migrations WHERE id = ?")
    .get(REWRITE_JOBS_MIGRATION_ID);
  if (applied) return;

  d.transaction(() => {
    addColumnIfMissing(d, "jobs", "resource_key", "TEXT");
    addColumnIfMissing(d, "content_refresh_tasks", "suggested_diagnosis", "TEXT");
    addColumnIfMissing(d, "content_refresh_tasks", "suggestion_revision", "INTEGER NOT NULL DEFAULT 0");
    addColumnIfMissing(d, "content_refresh_tasks", "suggest_job_id", "INTEGER");
    addColumnIfMissing(d, "content_refresh_tasks", "latest_apply_attempt_id", "INTEGER");
    addColumnIfMissing(d, "content_refresh_history", "latest_apply_attempt_id", "INTEGER");
    d.exec(`
      CREATE TABLE job_resource_leases (
        resource_key TEXT PRIMARY KEY,
        job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        lease_owner TEXT NOT NULL,
        lease_token TEXT NOT NULL,
        lease_expires_at_ms INTEGER NOT NULL,
        heartbeat_at_ms INTEGER NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX idx_job_resource_lease_expiry
        ON job_resource_leases(lease_expires_at_ms);

      CREATE TABLE rewrite_apply_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER REFERENCES content_refresh_tasks(id) ON DELETE SET NULL,
        job_id INTEGER UNIQUE REFERENCES jobs(id) ON DELETE SET NULL,
        page TEXT NOT NULL,
        post_id INTEGER NOT NULL,
        suggestion_revision INTEGER NOT NULL,
        suggested_title TEXT NOT NULL,
        suggested_meta TEXT,
        suggested_intro TEXT,
        baseline_clicks INTEGER NOT NULL DEFAULT 0,
        baseline_impressions INTEGER NOT NULL DEFAULT 0,
        baseline_ctr REAL,
        baseline_position REAL,
        state TEXT NOT NULL DEFAULT 'prepared'
          CHECK (state IN ('prepared','submitting','applied','uncertain','confirmed_absent','cancelled')),
        submission_token TEXT,
        submission_started_at TEXT,
        apply_result TEXT,
        diagnostics_dir TEXT,
        last_error TEXT,
        applied_at TEXT,
        measure_due_at TEXT,
        measured_at TEXT,
        measured_clicks INTEGER,
        measured_impressions INTEGER,
        measured_ctr REAL,
        measured_position REAL,
        measure_attempts INTEGER NOT NULL DEFAULT 0,
        last_measure_error TEXT,
        resolution_outcome TEXT
          CHECK (resolution_outcome IS NULL OR resolution_outcome IN ('confirmed_applied','confirmed_absent')),
        resolution_note TEXT,
        resolved_at TEXT,
        resolved_by TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX idx_rewrite_apply_measure_due
        ON rewrite_apply_attempts(state, measure_due_at)
        WHERE state = 'applied' AND measured_at IS NULL;
      CREATE INDEX idx_rewrite_apply_task
        ON rewrite_apply_attempts(task_id, id DESC);
      CREATE UNIQUE INDEX idx_rewrite_apply_active_revision
        ON rewrite_apply_attempts(task_id, suggestion_revision)
        WHERE state IN ('prepared','submitting','uncertain','applied');

      UPDATE jobs SET resource_key = 'tistory.write'
      WHERE queue_version = 1 AND type = 'publish.run'
        AND status IN ('pending','running');
    `);
    d.prepare(
      "INSERT INTO schema_migrations (id, applied_at) VALUES (?, datetime('now'))"
    ).run(REWRITE_JOBS_MIGRATION_ID);
  })();
}

const CONTENT_SAFETY_MIGRATION_ID = "006_content_safety_audits";

function runContentSafetyMigration(d: Database.Database) {
  const applied = d
    .prepare("SELECT 1 FROM schema_migrations WHERE id = ?")
    .get(CONTENT_SAFETY_MIGRATION_ID);
  if (applied) return;

  d.transaction(() => {
    d.exec(`
      CREATE TABLE draft_content_audits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
        draft_revision INTEGER NOT NULL,
        policy_version TEXT NOT NULL,
        model_id TEXT NOT NULL,
        generated_at TEXT NOT NULL,
        evidence_bundle TEXT NOT NULL,
        collection_errors TEXT NOT NULL DEFAULT '[]',
        claim_audit TEXT NOT NULL,
        audited_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(draft_id, draft_revision)
      );
      CREATE INDEX idx_draft_content_audits_current
        ON draft_content_audits(draft_id, draft_revision DESC);
    `);
    d.prepare(
      "INSERT INTO schema_migrations (id, applied_at) VALUES (?, datetime('now'))"
    ).run(CONTENT_SAFETY_MIGRATION_ID);
  })();
}

const TOPIC_STRATEGY_METADATA_MIGRATION_ID = "007_topic_strategy_metadata";

function runTopicStrategyMetadataMigration(d: Database.Database) {
  const applied = d
    .prepare("SELECT 1 FROM schema_migrations WHERE id = ?")
    .get(TOPIC_STRATEGY_METADATA_MIGRATION_ID);
  if (applied) return;

  d.transaction(() => {
    addColumnIfMissing(d, "topics", "suggestion_job_id", "INTEGER");
    addColumnIfMissing(d, "topics", "opportunity_id", "TEXT");
    addColumnIfMissing(d, "topics", "novel_reason", "TEXT");
    addColumnIfMissing(d, "topics", "reader_problem", "TEXT");
    addColumnIfMissing(d, "topics", "search_intent", "TEXT");
    addColumnIfMissing(d, "topics", "why_now", "TEXT");
    addColumnIfMissing(d, "topics", "freshness_class", "TEXT");
    addColumnIfMissing(d, "topics", "expires_at", "TEXT");
    addColumnIfMissing(d, "topics", "evidence_required", "TEXT");
    addColumnIfMissing(d, "topics", "semantic_identity", "TEXT");
    addColumnIfMissing(d, "topics", "cannibalization_warning", "TEXT");
    d.exec(`
      CREATE INDEX IF NOT EXISTS idx_topics_expires_at
        ON topics(status, expires_at) WHERE status = 'queued' AND expires_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_topics_semantic_identity
        ON topics(semantic_identity) WHERE semantic_identity IS NOT NULL;
    `);
    d.prepare(
      "INSERT INTO schema_migrations (id, applied_at) VALUES (?, datetime('now'))"
    ).run(TOPIC_STRATEGY_METADATA_MIGRATION_ID);
  })();
}

const CONTENT_REPAIR_MIGRATION_ID = "008_content_repair_loop";

function runContentRepairMigration(d: Database.Database) {
  const applied = d
    .prepare("SELECT 1 FROM schema_migrations WHERE id = ?")
    .get(CONTENT_REPAIR_MIGRATION_ID);
  if (applied) return;

  d.transaction(() => {
    addColumnIfMissing(d, "drafts", "quality_state", "TEXT");
    addColumnIfMissing(d, "drafts", "quality_reasons", "TEXT");
    addColumnIfMissing(d, "draft_content_audits", "quality_state", "TEXT");
    d.exec(`
      CREATE TABLE draft_repair_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
        draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
        source_revision INTEGER NOT NULL,
        result_revision INTEGER,
        attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 2),
        findings TEXT NOT NULL,
        strategies TEXT NOT NULL,
        evidence_additions TEXT NOT NULL DEFAULT '[]',
        before_excerpt TEXT NOT NULL,
        after_excerpt TEXT,
        compact_diff TEXT,
        result TEXT NOT NULL,
        remaining_blocks TEXT NOT NULL DEFAULT '[]',
        started_at TEXT NOT NULL,
        finished_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX idx_draft_repair_attempts_draft
        ON draft_repair_attempts(draft_id, id DESC);
      CREATE TABLE content_repair_stats (
        metric TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    d.prepare(
      "INSERT INTO schema_migrations (id, applied_at) VALUES (?, datetime('now'))"
    ).run(CONTENT_REPAIR_MIGRATION_ID);
  })();
}

const EDITORIAL_REVIEW_MIGRATION_ID = "009_independent_editorial_review";

function runEditorialReviewMigration(d: Database.Database) {
  const applied = d
    .prepare("SELECT 1 FROM schema_migrations WHERE id = ?")
    .get(EDITORIAL_REVIEW_MIGRATION_ID);
  if (applied) return;

  d.transaction(() => {
    addColumnIfMissing(d, "drafts", "editorial_policy_version", "TEXT");
    d.exec(`
      CREATE TABLE draft_editorial_reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
        draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
        draft_revision INTEGER NOT NULL,
        review_sequence INTEGER NOT NULL CHECK (review_sequence > 0),
        rubric_version TEXT NOT NULL,
        model_id TEXT NOT NULL,
        independence_mode TEXT NOT NULL
          CHECK (independence_mode IN ('independent_model','same_model_fresh_context')),
        content_hash TEXT NOT NULL,
        scores TEXT NOT NULL,
        findings TEXT NOT NULL,
        verdict TEXT NOT NULL
          CHECK (verdict IN ('PASS','REPAIRABLE','RESEARCH_REQUIRED','REJECTED')),
        confidence REAL NOT NULL CHECK (confidence BETWEEN 0 AND 1),
        validation_error TEXT,
        reviewed_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(draft_id, draft_revision, review_sequence)
      );
      CREATE INDEX idx_draft_editorial_reviews_content
        ON draft_editorial_reviews(draft_id, content_hash, id DESC);
      CREATE TRIGGER draft_editorial_reviews_immutable_update
        BEFORE UPDATE ON draft_editorial_reviews
        BEGIN SELECT RAISE(ABORT, 'draft editorial reviews are immutable'); END;

      CREATE TABLE editorial_repair_receipts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
        draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
        source_revision INTEGER NOT NULL,
        result_revision INTEGER,
        source_review_id INTEGER NOT NULL REFERENCES draft_editorial_reviews(id),
        patches TEXT NOT NULL DEFAULT '[]',
        outcome TEXT NOT NULL,
        reasons TEXT NOT NULL DEFAULT '[]',
        deterministic_audit TEXT NOT NULL,
        before_hash TEXT NOT NULL,
        after_hash TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(job_id)
      );
      CREATE INDEX idx_editorial_repair_receipts_draft
        ON editorial_repair_receipts(draft_id, id DESC);

      CREATE TABLE editorial_feedback_stats (
        metric TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    d.prepare(
      "INSERT INTO schema_migrations (id, applied_at) VALUES (?, datetime('now'))"
    ).run(EDITORIAL_REVIEW_MIGRATION_ID);
  })();
}

const DRAFT_HANDOFF_MIGRATION_ID = "010_publish_draft_handoff";

// 캡차 플래그가 켜진 계정에서 쓰는 '임시저장 모드'용 컬럼.
// 임시저장은 캡차 게이트를 타지 않으므로(POST /manage/drafts) 자동화가 글을 다
// 만들어 티스토리 임시저장함에 넣어두고, 마지막 발행 클릭만 사람이 한다.
// - publish_job_items.mode: 이 항목을 어떤 방식으로 처리했는지('publish'|'draft')
// - publish_job_items.handoff_at: 사람이 '발행 완료' 처리한 시각(NULL이면 대기 중)
// - drafts.tistory_draft_sequence: 티스토리가 준 임시저장 번호(중복 저장 방지·재저장 시 갱신)
function runDraftHandoffMigration(d: Database.Database) {
  const applied = d
    .prepare("SELECT 1 FROM schema_migrations WHERE id = ?")
    .get(DRAFT_HANDOFF_MIGRATION_ID);
  if (applied) return;

  d.transaction(() => {
    addColumnIfMissing(
      d,
      "publish_job_items",
      "mode",
      "TEXT NOT NULL DEFAULT 'publish' CHECK (mode IN ('publish', 'draft'))"
    );
    addColumnIfMissing(d, "publish_job_items", "handoff_at", "TEXT");
    addColumnIfMissing(d, "drafts", "tistory_draft_sequence", "INTEGER");
    d.exec(`
      CREATE INDEX IF NOT EXISTS idx_publish_job_items_draft_handoff
        ON publish_job_items(mode, handoff_at)
        WHERE mode = 'draft' AND handoff_at IS NULL;
    `);
    d.prepare(
      "INSERT INTO schema_migrations (id, applied_at) VALUES (?, datetime('now'))"
    ).run(DRAFT_HANDOFF_MIGRATION_ID);
  })();
}

const ITEM_CLEARED_MIGRATION_ID = "011_publish_item_cleared";

// 화면 정리('초기화')용 컬럼. 배치가 중단될 때마다 취소 항목이 수십 개씩 쌓이고,
// 미해결 '확인 필요' 1건은 나흘 지난 배치를 활성 배치로 되살려 화면에 붙잡아 둔다.
// 항목을 지우지 않고 cleared_at만 찍어 조회에서 빼므로 이력·감사는 그대로 남는다.
function runItemClearedMigration(d: Database.Database) {
  const applied = d
    .prepare("SELECT 1 FROM schema_migrations WHERE id = ?")
    .get(ITEM_CLEARED_MIGRATION_ID);
  if (applied) return;

  d.transaction(() => {
    addColumnIfMissing(d, "publish_job_items", "cleared_at", "TEXT");
    d.prepare(
      "INSERT INTO schema_migrations (id, applied_at) VALUES (?, datetime('now'))"
    ).run(ITEM_CLEARED_MIGRATION_ID);
  })();
}

const HARVEST_MIGRATION_ID = "012_harvest_experiment";

// 수확 실험(2주) 계측용 테이블.
// 애드센스 수익은 API 연동이 없어 사람이 하루 한 줄씩 적는다(콘솔에서 숫자만 보고 입력).
// 클릭은 GSC에서 채워 넣으므로, 한 행이 '그날의 수익 ÷ 그날의 방문' = 세션당 가치를 만든다.
// 실험의 판정 기준은 총수익이 아니라 세션당 가치다 — 발행을 멈춰 트래픽이 흔들려도
// 수익모델 교체의 효과만 분리해서 볼 수 있어야 하기 때문.
function runHarvestExperimentMigration(d: Database.Database) {
  const applied = d
    .prepare("SELECT 1 FROM schema_migrations WHERE id = ?")
    .get(HARVEST_MIGRATION_ID);
  if (applied) return;

  d.transaction(() => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS harvest_revenue (
        date TEXT PRIMARY KEY,
        adsense_usd REAL NOT NULL DEFAULT 0,
        affiliate_krw REAL NOT NULL DEFAULT 0,
        clicks INTEGER,
        note TEXT,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      -- 소급 수익화를 적용한 글. 본문 HTML만 봐도 멱등 판정은 되지만,
      -- '346개 중 어디까지 손댔나'를 매번 라이브 조회 없이 보려면 기록이 필요하다.
      CREATE TABLE IF NOT EXISTS harvest_monetized (
        page TEXT PRIMARY KEY,
        post_id TEXT,
        ads_inserted INTEGER NOT NULL DEFAULT 0,
        cta_inserted INTEGER NOT NULL DEFAULT 0,
        detail TEXT,
        applied_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    d.prepare(
      "INSERT INTO schema_migrations (id, applied_at) VALUES (?, datetime('now'))"
    ).run(HARVEST_MIGRATION_ID);
  })();
}

function runDeletedRemoteEffectsMigration(d: Database.Database) {
  const migration = "013_deleted_remote_effects";
  if (d.prepare("SELECT 1 FROM schema_migrations WHERE id = ?").get(migration)) return;
  d.transaction(() => {
    d.exec(`CREATE TABLE deleted_remote_effects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      entity_id INTEGER NOT NULL,
      evidence TEXT NOT NULL,
      deleted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(kind, entity_id, evidence)
    )`);
    // No foreign keys: ordinary cleanup must not erase the evidence used to
    // reject a backup that predates a cancellation, resolution, or deletion.
    const records = [
      { table: "posts", when: "1", columns: ["draft_id", "tistory_url", "scheduled_at", "published_at", "cancelled_at", "created_at", "scheduled_verified", "schedule_verification_detail"] },
      { table: "publish_job_items", when: "OLD.status IN ('submitting','uncertain','scheduled') OR OLD.post_id IS NOT NULL OR OLD.resolution_outcome IS NOT NULL OR OLD.handoff_at IS NOT NULL", columns: ["job_id", "draft_id", "topic_id", "mode", "title", "scheduled_at", "status", "post_id", "tistory_url", "handoff_at", "resolution_outcome", "resolution_note", "resolved_at", "created_at"] },
      { table: "drafts", when: "OLD.tistory_draft_sequence IS NOT NULL", columns: ["topic_id", "tistory_draft_sequence"] },
      { table: "topics", when: "OLD.has_post_history != 0", columns: ["has_post_history", "created_at"] },
      { table: "rewrite_apply_attempts", when: "OLD.state IN ('submitting','uncertain','applied','confirmed_absent') OR OLD.submission_token IS NOT NULL OR OLD.resolution_outcome IS NOT NULL", columns: ["page", "post_id", "suggestion_revision", "suggested_title", "state", "submission_token", "submission_started_at", "apply_result", "applied_at", "resolution_outcome", "resolution_note", "resolved_at", "created_at"] },
    ];
    for (const record of records) {
      const fields = record.columns.map(column => `'${column}', OLD.${column}`).join(", ");
      d.exec(`CREATE TRIGGER archive_deleted_${record.table} BEFORE DELETE ON ${record.table}
        WHEN ${record.when} BEGIN
          INSERT OR IGNORE INTO deleted_remote_effects (kind, entity_id, evidence)
          VALUES ('${record.table}', OLD.id, json_object(${fields}));
        END`);
    }
    d.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, datetime('now'))").run(migration);
  })();
}

function addColumnIfMissing(
  d: Database.Database,
  table: string,
  column: string,
  definition: string
) {
  const rows = d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (rows.some((row) => row.name === column)) return;
  d.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export type TopicStatus =
  | "queued"
  | "drafting"
  | "thumbnailing"
  | "review"
  | "ready" // 검수 완료 → 예약 발행 대기
  | "scheduled" // 티스토리에 예약글로 등록됨
  | "published" // (레거시) 수동 발행 완료
  | "archived";

// ===== 설정(settings) 헬퍼 =====
export function getSetting(key: string): string | null {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(key) as
    | { value: string | null }
    | undefined;
  return row?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  db()
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
    )
    .run(key, value);
}

// 하루 발행 개수 (1~5, 기본 2)
// 2026-06 전략 변경: 양산 패턴(scaled content abuse) 리스크 완화를 위해 발행량을 낮추고
// 글당 품질·깊이에 집중. 기본값을 3 → 2로 하향.
// 2026-07 캡차 대응: 임시저장 모드에서는 사람이 글당 1분씩 직접 발행해야 하므로
// 1개도 선택할 수 있게 하한을 2 → 1로 내렸다.
export const DAILY_PUBLISH_COUNT_KEY = "daily_publish_count";
export const DEFAULT_DAILY_PUBLISH_COUNT = 2;
export const MIN_DAILY_PUBLISH_COUNT = 1;
export const MAX_DAILY_PUBLISH_COUNT = 5;
export const EXCLUDE_WEEKENDS_KEY = "schedule_exclude_weekends";

export function getDailyPublishCount(): number {
  const raw = getSetting(DAILY_PUBLISH_COUNT_KEY);
  const n = raw ? Number(raw) : DEFAULT_DAILY_PUBLISH_COUNT;
  if (!Number.isFinite(n) || n < MIN_DAILY_PUBLISH_COUNT || n > MAX_DAILY_PUBLISH_COUNT) {
    return DEFAULT_DAILY_PUBLISH_COUNT;
  }
  return Math.floor(n);
}

export function getScheduleExcludeWeekends(): boolean {
  return getSetting(EXCLUDE_WEEKENDS_KEY) === "1";
}

// 발행 방식 — 'publish'(자동 예약 발행) | 'draft'(임시저장 후 사람이 발행).
// 계정에 캡차 플래그가 걸리면 자동 발행이 서버에서 막히므로(project_kakao_captcha)
// 'draft' 모드로 두면 자동화가 티스토리 임시저장함까지 글을 만들어 넣고,
// 사람은 관리자에서 예약 시각 지정 + 발행 클릭(캡차 1회)만 한다.
export type PublishMode = "publish" | "draft";
export const PUBLISH_MODE_KEY = "publish_mode";
export const DEFAULT_PUBLISH_MODE: PublishMode = "publish";

export function getPublishMode(): PublishMode {
  return getSetting(PUBLISH_MODE_KEY) === "draft" ? "draft" : DEFAULT_PUBLISH_MODE;
}

// 인아티클 애드센스 광고 유닛 (본문 중간·하단 자동 삽입용).
// 애드센스 관리자 > 광고 > 광고 단위 > '콘텐츠 내 자동 삽입 광고'에서 발급한 slot ID를
// settings에 저장하면 발행 시 자동 삽입된다. slot 미설정 시 조용히 생략.
export const ADSENSE_CLIENT_KEY = "adsense_client_id";
export const ADSENSE_IN_ARTICLE_SLOT_KEY = "adsense_in_article_slot";
// 애드센스 퍼블리셔 ID. 계정 식별자라 코드에 박지 않고 환경변수로 주입한다.
// 미설정이면 getAdsenseConfig()가 null을 반환해 광고 없이 발행된다(안전한 기본값).
export const DEFAULT_ADSENSE_CLIENT = process.env.ADSENSE_CLIENT_ID?.trim() ?? "";

export function getAdsenseConfig(): { clientId: string; slotId: string } | null {
  const clientId = getSetting(ADSENSE_CLIENT_KEY) ?? DEFAULT_ADSENSE_CLIENT;
  const slotId = getSetting(ADSENSE_IN_ARTICLE_SLOT_KEY);
  if (!clientId || !slotId) return null;
  return { clientId, slotId };
}

// 수확 모드 — 켜면 '돈 쓰는 작업'(주제 추천·초안 생성·발행)이 API 레이어에서 막힌다.
// 2주 실험의 전제가 "새 글을 만들지 않는다"이고, 초안 생성 1건이 곧 API 비용이라
// 의지에 맡기지 않고 스위치로 잠근다. 리라이트·제휴/광고 삽입은 값이 거의 없어 허용.
export const HARVEST_MODE_KEY = "harvest_mode";

export function getHarvestMode(): boolean {
  return getSetting(HARVEST_MODE_KEY) === "1";
}

export interface Topic {
  id: number;
  title: string;
  keyword: string | null;
  category: string;
  difficulty: number;
  status: TopicStatus;
  sort_order: number;
  opportunity_type: string | null;
  opportunity_score: number | null;
  opportunity_signals: string | null;
  competition_score: number | null;
  competition_difficulty: string | null;
  recommendation_reason: string | null;
  created_at: string;
}

export interface Draft {
  id: number;
  topic_id: number;
  title: string | null;
  body_md: string | null;
  tags: string | null;
  meta_description: string | null;
  tistory_category: string | null;
  selected_thumbnail_key: string | null;
  generated_at: string | null;
  auto_saved_at: string | null;
  updated_at: string;
}
