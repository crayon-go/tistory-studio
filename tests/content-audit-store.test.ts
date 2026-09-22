import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { currentDraftAudit, inheritDraftContentAudit, insertDraftContentAudit } from "../src/lib/content-audit-store";
import { CONTENT_POLICY_VERSION } from "../src/lib/content-policy";
import type { ContentSafetyAudit } from "../src/lib/content-safety";

function fixture() {
  const conn = new Database(":memory:");
  conn.exec(`
    CREATE TABLE drafts (id INTEGER PRIMARY KEY, revision INTEGER, title TEXT, body_md TEXT,
      meta_description TEXT, quality_state TEXT, quality_reasons TEXT);
    CREATE TABLE draft_content_audits (draft_id INTEGER, draft_revision INTEGER, policy_version TEXT,
      model_id TEXT, generated_at TEXT, evidence_bundle TEXT, collection_errors TEXT,
      claim_audit TEXT, quality_state TEXT, audited_at TEXT, PRIMARY KEY (draft_id, draft_revision));
    INSERT INTO drafts (id, revision, title, body_md) VALUES (1, 1, 'Alpha', 'Alpha');
  `);
  return conn;
}

const input = {
  draftId: 1, draftRevision: 1, title: "Alpha", bodyMd: "Alpha", metaDescription: null,
  modelId: "offline", generatedAt: "2026-07-12",
  evidenceBundle: { policyVersion: CONTENT_POLICY_VERSION, collectedAt: "2026-07-12", entries: [{
    id: "good", type: "OFFICIAL_SOURCE" as const, source: "Alpha", sourceUrl: "https://example.test/docs",
    fact: "Alpha installation instructions", retrievedAt: "2026-07-12",
  }] },
};

describe("content-audit-store critical coverage", () => {
  it("preserves critical-only research state on upsert, rewritten revisions and inheritance", () => {
    const conn = fixture();
    try {
      for (const error of [
        "https://example.test/docs missing critical selector: /required exception/",
        "https://example.test/docs critical selector exceeds excerpt budget (1600): /required exception/",
      ]) {
        for (const collectionErrors of [[error], JSON.stringify([error])]) {
          for (const qualityState of [undefined, "PASSED", "PASSED_WITH_WARNINGS"] as const) {
            const audit = insertDraftContentAudit(conn, { ...input, collectionErrors, qualityState });
            assert.equal(audit.qualityState, "RESEARCH_REQUIRED");
            assert.deepEqual(audit.findings.map((finding) => finding.code), ["critical_official_evidence_incomplete"]);
            const stored = currentDraftAudit(conn, 1, 1)!;
            assert.equal(stored.quality_state, "RESEARCH_REQUIRED");
            assert.equal((JSON.parse(stored.claim_audit) as ContentSafetyAudit).qualityState, "RESEARCH_REQUIRED");
            assert.deepEqual(JSON.parse(stored.collection_errors), [error]);
            assert.equal((conn.prepare("SELECT quality_state FROM drafts WHERE id = 1").get() as { quality_state: string }).quality_state, "RESEARCH_REQUIRED");
          }
        }
      }
      const stored = currentDraftAudit(conn, 1, 1)!;
      conn.prepare("UPDATE drafts SET revision = 2, body_md = 'Alpha instructions' WHERE id = 1").run();
      const rewritten = insertDraftContentAudit(conn, { ...input, draftRevision: 2, bodyMd: "Alpha instructions",
        evidenceBundle: stored.evidence_bundle, collectionErrors: stored.collection_errors });
      assert.equal(rewritten.qualityState, "RESEARCH_REQUIRED");
      conn.prepare("UPDATE drafts SET revision = 3 WHERE id = 1").run();
      assert.equal(inheritDraftContentAudit(conn, 1, 2, 3)?.qualityState, "RESEARCH_REQUIRED");
      assert.equal(currentDraftAudit(conn, 1, 3)?.quality_state, "RESEARCH_REQUIRED");
    } finally {
      conn.close();
    }
  });

  it("does not turn optional collection failures into research requirements", () => {
    const conn = fixture();
    try {
      const audit = insertDraftContentAudit(conn, { ...input, collectionErrors: ["https://example.test/docs HTTP 503"] });
      assert.equal(audit.qualityState, "PASSED");
      assert.deepEqual(audit.findings, []);
      assert.equal(currentDraftAudit(conn, 1, 1)?.quality_state, "PASSED");
    } finally {
      conn.close();
    }
  });
});
