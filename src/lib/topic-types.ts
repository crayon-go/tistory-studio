// 클라이언트·컴포넌트에서 공유하는 토픽 관련 타입.

export type TopicStatus =
  | "queued"
  | "drafting"
  | "thumbnailing"
  | "review" // 초안은 있으나 발행대기 필수 항목이 빠져 확인 필요
  | "ready" // 자동 생성 완료 → 예약 발행 대기
  | "scheduled" // 티스토리에 예약글로 등록됨
  | "published" // (레거시) 수동 발행 완료
  | "archived";

export interface TopicRow {
  id: number;
  title: string;
  keyword: string | null;
  category: string;
  difficulty: number;
  status: TopicStatus;
  has_post_history: boolean; // 발행을 시도한 적 있음 (취소돼도 내려가지 않음)
  has_live_post?: boolean; // 티스토리에 실제로 남아 있는 글 (발행됨 또는 활성 예약글)
  publish_in_flight?: boolean; // 발행 작업 진행 중 또는 확인 대기
  draft_id: number | null;
  scheduled_at?: string | null; // 예약 발행 일시 (ISO). scheduled 상태에서만 채워짐.
  opportunity_type?: string | null;
  opportunity_score?: number | null;
  opportunity_signals?: string | null;
  competition_score?: number | null;
  competition_difficulty?: string | null;
  recommendation_reason?: string | null;
  suggestion_job_id?: number | null;
  opportunity_id?: string | null;
  novel_reason?: string | null;
  reader_problem?: string | null;
  search_intent?: string | null;
  why_now?: string | null;
  freshness_class?: string | null;
  expires_at?: string | null;
  evidence_required?: string | null;
  semantic_identity?: string | null;
  cannibalization_warning?: string | null;
  is_stale?: boolean;
  pipeline_issue?: string | null; // 자동 진행(초안 → 발행대기)이 멈춘 이유. queued/review에서만 채워짐.
}

// 초안 생성 진행 상태 (TopicCard, ProgressBar에서 사용)
// Durable draft job progress projected into TopicCard.
export interface CreatingState {
  topicId: number;
  jobId: number;
  draftId: number | null; // 초안 행이 만들어진 시점부터 채워짐 (이미지 단계 진입 신호)
  status: "pending" | "running";
  cancelRequested: boolean;
  startedAt: number;
  phase: "drafting" | "humanizing" | "repairing" | "editorial" | "thumbnailing";
  // drafting 단계 진척도
  outputTokens: number;
  outputChars: number;
  estimatedTotal: number;
  lastTokenAt: number; // 마지막으로 토큰을 받은 시각 (stall 감지용)
  // 이미지 생성 단계 진척도 (메인 이미지 1장)
  thumbsDone: number;
  thumbsFailed: number;
  thumbsTotal: number;
}
