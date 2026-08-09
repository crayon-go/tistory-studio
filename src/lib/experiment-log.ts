import type { Database } from "better-sqlite3";
import { chooseThumbnailConcept } from "./thumbnails";

export interface ExperimentRow {
  topic_id: number;
  status: string | null;
  opportunity_type: string | null;
  opportunity_score: number | null;
  opportunity_signals: string | null;
  competition_difficulty: string | null;
  thumbnail_concept: string | null;
  body_len: number;
  h2_count: number;
  tag_count: number;
  clicks_7d: number | null;
  impressions_7d: number | null;
  ctr_7d: number | null;
  clicks_21d: number | null;
  impressions_21d: number | null;
  ctr_21d: number | null;
  clicks_60d: number | null;
  impressions_60d: number | null;
  ctr_60d: number | null;
}

export interface ExperimentSummaryBucket {
  key: string;
  count: number;
  avgOpportunityScore: number;
  avgBodyLen: number;
  avgH2: number;
  measured: number;
  clicks: number;
  impressions: number;
  ctr: number;
}

export function upsertExperimentSnapshot(conn: Database, topicId: number): void {
  const row = conn
    .prepare(
      `SELECT t.id as topic_id, t.status, t.title as topic_title,
              t.opportunity_type, t.opportunity_score, t.opportunity_signals, t.competition_difficulty,
              d.id as draft_id, d.title as draft_title, d.body_md, d.tags,
              p.id as post_id, p.scheduled_at, p.published_at
       FROM topics t
       LEFT JOIN drafts d ON d.topic_id = t.id
       LEFT JOIN posts p ON p.draft_id = d.id AND p.cancelled_at IS NULL
       WHERE t.id = ?
       ORDER BY p.id DESC
       LIMIT 1`
    )
    .get(topicId) as {
    topic_id: number;
    status: string;
    topic_title: string;
    opportunity_type: string | null;
    opportunity_score: number | null;
    opportunity_signals: string | null;
    competition_difficulty: string | null;
    draft_id: number | null;
    draft_title: string | null;
    body_md: string | null;
    tags: string | null;
    post_id: number | null;
    scheduled_at: string | null;
    published_at: string | null;
  } | undefined;
  if (!row) return;

  const body = row.body_md ?? "";
  const title = row.draft_title ?? row.topic_title;
  const thumbnailConcept = row.draft_id
    ? chooseThumbnailConcept({ title, keyword: null, category: row.opportunity_type ?? "" })
    : null;

  conn
    .prepare(
      `INSERT INTO content_experiments (
        topic_id, draft_id, post_id, title, status, opportunity_type, opportunity_score,
        opportunity_signals, competition_difficulty, thumbnail_concept, body_len,
        h2_count, tag_count, scheduled_at, published_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(topic_id) DO UPDATE SET
        draft_id = excluded.draft_id,
        post_id = excluded.post_id,
        title = excluded.title,
        status = excluded.status,
        opportunity_type = excluded.opportunity_type,
        opportunity_score = excluded.opportunity_score,
        opportunity_signals = excluded.opportunity_signals,
        competition_difficulty = excluded.competition_difficulty,
        thumbnail_concept = excluded.thumbnail_concept,
        body_len = excluded.body_len,
        h2_count = excluded.h2_count,
        tag_count = excluded.tag_count,
        scheduled_at = excluded.scheduled_at,
        published_at = excluded.published_at,
        updated_at = datetime('now')`
    )
    .run(
      row.topic_id,
      row.draft_id,
      row.post_id,
      title,
      row.status,
      row.opportunity_type,
      row.opportunity_score,
      row.opportunity_signals,
      row.competition_difficulty,
      thumbnailConcept,
      body.length,
      (body.match(/^##\s+/gm) ?? []).length,
      splitTags(row.tags ?? "").length,
      row.scheduled_at,
      row.published_at
    );
}

export function updateExperimentMeasurement(
  conn: Database,
  input: { topicId: number; measureDay: number; clicks: number; impressions: number; ctr: number; position: number }
): void {
  const suffix = input.measureDay === 7 ? "7d" : input.measureDay === 21 ? "21d" : input.measureDay === 60 ? "60d" : null;
  if (!suffix) return;
  conn
    .prepare(
      `UPDATE content_experiments
       SET clicks_${suffix} = ?, impressions_${suffix} = ?, ctr_${suffix} = ?, position_${suffix} = ?, updated_at = datetime('now')
       WHERE topic_id = ?`
    )
    .run(input.clicks, input.impressions, input.ctr, input.position, input.topicId);
}

export function summarizeExperiments(rows: ExperimentRow[]): ExperimentSummaryBucket[] {
  const map = new Map<string, ExperimentRow[]>();
  for (const row of rows) {
    const key = row.opportunity_type ?? "unknown";
    const list = map.get(key) ?? [];
    list.push(row);
    map.set(key, list);
  }
  return [...map.entries()]
    .map(([key, list]) => summarizeBucket(key, list))
    .sort((a, b) => b.count - a.count || b.clicks - a.clicks);
}

function summarizeBucket(key: string, rows: ExperimentRow[]): ExperimentSummaryBucket {
  const measuredRows = rows.filter((row) => row.impressions_21d !== null || row.impressions_7d !== null || row.impressions_60d !== null);
  const clicks = rows.reduce((sum, row) => sum + (row.clicks_60d ?? row.clicks_21d ?? row.clicks_7d ?? 0), 0);
  const impressions = rows.reduce((sum, row) => sum + (row.impressions_60d ?? row.impressions_21d ?? row.impressions_7d ?? 0), 0);
  return {
    key,
    count: rows.length,
    avgOpportunityScore: average(rows.map((row) => row.opportunity_score ?? 0)),
    avgBodyLen: average(rows.map((row) => row.body_len)),
    avgH2: average(rows.map((row) => row.h2_count)),
    measured: measuredRows.length,
    clicks,
    impressions,
    ctr: impressions > 0 ? clicks / impressions : 0,
  };
}

function splitTags(tags: string): string[] {
  return tags.split(",").map((tag) => tag.trim()).filter(Boolean);
}

function average(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}
