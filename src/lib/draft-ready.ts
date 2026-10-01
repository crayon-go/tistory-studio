import { db } from "./db";
import { canTransitionTopicStatus, transitionTopicStatus } from "./topic-state";
import { publishPlanChecks, publishHardBlocks } from "./publish-plan";
import { normalizeDraftStructure } from "./draft-structure";
import { ensureSelectedThumbnailValid } from "./thumbnail-cache";

export type DraftReadyResult =
  | { ok: true }
  | {
      ok: false;
      status: 400 | 404 | 409 | 422;
      error: string;
      blocks?: ReturnType<typeof publishHardBlocks>;
    };

// 초안을 발행대기(ready)로 올린다. 초안 생성 워커가 끝나면 자동으로 호출하고,
// 편집기에서 고친 글은 /api/publish/ready로 같은 검사를 다시 거친다.
// 실제 티스토리 업로드는 메인 페이지의 "예약 발행 실행"이 일괄 처리.
export async function promoteDraftToReady(
  conn: ReturnType<typeof db>,
  draftId: number
): Promise<DraftReadyResult> {
  const draft = conn
    .prepare(
      `SELECT d.id, d.topic_id, d.title, d.body_md, d.tags, d.meta_description,
              d.selected_thumbnail_key, d.tistory_category,
               t.status as topic_status, t.keyword, t.category,
               a.policy_version as content_policy_version,
               a.evidence_bundle, a.collection_errors,
               COALESCE(d.quality_state, a.quality_state) as quality_state,
               d.editorial_policy_version
        FROM drafts d JOIN topics t ON t.id = d.topic_id
        LEFT JOIN draft_content_audits a
          ON a.draft_id = d.id AND a.draft_revision = d.revision
       WHERE d.id = ?`
    )
    .get(draftId) as
    | {
        id: number;
        topic_id: number;
        title: string;
        body_md: string | null;
        tags: string | null;
        meta_description: string | null;
        selected_thumbnail_key: string | null;
        tistory_category: string | null;
        topic_status: string;
        keyword: string | null;
        category: string;
        content_policy_version: string | null;
        evidence_bundle: string | null;
        collection_errors: string | null;
        quality_state: string | null;
        editorial_policy_version: string | null;
      }
    | undefined;

  if (!draft) return { ok: false, status: 404, error: "draft not found" };

  if (!draft.body_md || draft.body_md.trim().length === 0) {
    return { ok: false, status: 400, error: "본문이 비어 있습니다." };
  }
  if (!draft.selected_thumbnail_key) {
    return { ok: false, status: 400, error: "대표 이미지가 선택되지 않았습니다." };
  }
  // 이미 예약/발행된 글은 되돌리지 않음.
  if (draft.topic_status === "scheduled" || draft.topic_status === "published") {
    return { ok: false, status: 409, error: `이미 ${draft.topic_status} 상태입니다.` };
  }
  if (!canTransitionTopicStatus(draft.topic_status, "ready")) {
    return {
      ok: false,
      status: 409,
      error: `현재 상태(${draft.topic_status})에서는 발행대기로 전환할 수 없습니다.`,
    };
  }

  // 발행을 물리적으로 불가능하게 만드는 기계적 필수조건(대표 이미지·카테고리·script 태그)만
  // 승격 시점에 차단한다. 품질·편집 평가는 발행을 막지 않으며 생성 시점에서 책임진다.
  // 발행 경로와 동일하게 구조 정규화(선두 요약 제거) 후 검사한다.
  const normalized = normalizeDraftStructure(draft.body_md);
  const thumbnail = await ensureSelectedThumbnailValid(conn, draft.id, draft.selected_thumbnail_key);
  const blocking = publishHardBlocks(
    publishPlanChecks({
      title: draft.title,
      body_md: normalized.bodyMd,
      tags: draft.tags,
      meta_description: draft.meta_description,
      keyword: draft.keyword,
      selected_thumbnail_key: draft.selected_thumbnail_key,
      tistory_category: draft.tistory_category ?? draft.category ?? null,
      content_policy_version: draft.content_policy_version,
      evidence_bundle: draft.evidence_bundle,
      collection_errors: draft.collection_errors,
      quality_state: draft.quality_state,
      thumbnail_validation: { ok: thumbnail.ok, error: thumbnail.error },
    })
  );
  if (blocking.length > 0) {
    return {
      ok: false,
      status: 422,
      error: `발행 필수 항목 누락: ${blocking.map((c) => `${c.label} (${c.detail})`).join(", ")}`,
      blocks: blocking,
    };
  }

  transitionTopicStatus(conn, draft.topic_id, "ready");
  return { ok: true };
}
