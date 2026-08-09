// 기존 발행글 저성과 재점검 — 순수 분류 로직 (I/O 없음, 단위 테스트 대상).
//
// 목적: 구글이 권장하는 "저품질·중복 콘텐츠 정리"를 데이터로 뒷받침한다.
// GSC 90일 페이지 성과 + (가능하면) 발행일을 받아, 각 글을 다음으로 분류한다:
//   - healthy   : 충분한 노출/클릭. 손대지 말 것.
//   - watch     : 노출은 있으나 약함. 리라이트 후보.
//   - improve   : 노출 있는데 CTR/순위가 나쁨. 제목·도입부 개선 권장.
//   - prune     : 발행된 지 충분히 지났는데 노출이 사실상 0. 통합/삭제(또는 대대적 재작성) 후보.
//   - too_new   : 발행 후 얼마 안 됨. 판정 보류(저성과로 보지 않음).
//
// "양산 패턴" 리스크 완화 관점: prune 글이 많을수록 사이트 전체 평가가 눌릴 수 있으므로
// 이들을 정리(통합·개선·삭제)하는 것이 사이트 품질 회복에 직접 기여한다.

export type AuditVerdict = "healthy" | "watch" | "improve" | "prune" | "too_new";

export interface AuditInput {
  url: string;
  title: string | null;
  impressions: number;
  clicks: number;
  ctr: number;
  position: number;
  ageDays: number | null; // 발행 후 경과일. 모르면 null.
}

export interface AuditResult extends AuditInput {
  verdict: AuditVerdict;
  reason: string;
  recommendation: string;
}

// 발행 후 이 일수 미만이면 아직 평가하지 않는다 (구글 색인·랭킹 안정화 기간).
export const MIN_AGE_DAYS = 21;
// 90일 노출이 이 값 미만이면 사실상 "검색에서 안 보이는" 글.
const PRUNE_IMPRESSIONS = 10;
// 약하지만 살아있는 글의 노출 하한.
const WATCH_IMPRESSIONS = 50;

export function classifyPost(input: AuditInput): AuditResult {
  const base = { ...input };

  // 1) 너무 최근 글 — 판정 보류 (age를 알 때만 적용)
  if (input.ageDays !== null && input.ageDays < MIN_AGE_DAYS) {
    return {
      ...base,
      verdict: "too_new",
      reason: `발행 ${input.ageDays}일 — 평가 유보(최소 ${MIN_AGE_DAYS}일)`,
      recommendation: "조금 더 지켜본 뒤 판단",
    };
  }

  // 2) 노출 거의 0 — prune 후보 (검색에서 안 보임)
  if (input.impressions < PRUNE_IMPRESSIONS) {
    return {
      ...base,
      verdict: "prune",
      reason: `90일 노출 ${input.impressions}회 — 검색에서 거의 안 보임`,
      recommendation:
        "유사 주제 글과 통합하거나, 대대적으로 재작성하거나, 가치가 없으면 삭제(noindex)",
    };
  }

  // 3) 노출은 있는데 약함 — watch
  if (input.impressions < WATCH_IMPRESSIONS) {
    return {
      ...base,
      verdict: "watch",
      reason: `90일 노출 ${input.impressions}회 — 노출 약함`,
      recommendation: "제목·키워드 보강으로 노출 확대 시도 (리라이트 큐 등록 후보)",
    };
  }

  // 4) 노출 충분한데 클릭이 안 됨(CTR 낮음) 또는 순위가 낮음 — improve
  if (input.ctr < 0.01 && input.impressions >= WATCH_IMPRESSIONS) {
    return {
      ...base,
      verdict: "improve",
      reason: `노출 ${input.impressions}회인데 CTR ${(input.ctr * 100).toFixed(1)}% — 클릭 유도 실패`,
      recommendation: "제목·메타(도입부)를 검색의도에 맞게 개선 → CTR 끌어올리기",
    };
  }
  if (input.position > 20 && input.impressions >= WATCH_IMPRESSIONS) {
    return {
      ...base,
      verdict: "improve",
      reason: `평균 순위 ${input.position.toFixed(1)}위 — 2페이지 밖`,
      recommendation: "본문 보강·내부 링크로 순위 끌어올리기",
    };
  }

  // 5) 그 외 — 건강
  return {
    ...base,
    verdict: "healthy",
    reason: `노출 ${input.impressions}회 · CTR ${(input.ctr * 100).toFixed(1)}%`,
    recommendation: "유지",
  };
}

// 분류 결과를 우선순위로 정렬 (정리 시급한 것부터): prune → improve → watch → 나머지.
const VERDICT_ORDER: Record<AuditVerdict, number> = {
  prune: 0,
  improve: 1,
  watch: 2,
  healthy: 3,
  too_new: 4,
};

export function sortByActionPriority(rows: AuditResult[]): AuditResult[] {
  return [...rows].sort((a, b) => {
    const o = VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict];
    if (o !== 0) return o;
    // 같은 등급 내에서는 노출 많은 글부터 (개선 효과가 큼)
    return b.impressions - a.impressions;
  });
}

export interface AuditSummary {
  healthy: number;
  watch: number;
  improve: number;
  prune: number;
  too_new: number;
  total: number;
}

export function summarize(rows: AuditResult[]): AuditSummary {
  const s: AuditSummary = { healthy: 0, watch: 0, improve: 0, prune: 0, too_new: 0, total: rows.length };
  for (const r of rows) s[r.verdict]++;
  return s;
}
