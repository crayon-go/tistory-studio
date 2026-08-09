// 리라이트(자동 수정) 효과 측정 — 순수 로직 (I/O 없음, 단위 테스트 대상).
//
// 흐름:
//   1) apply 성공 → content_refresh_history에 baseline_ctr 저장 + measure_due_at = +MEASURE_DELAY_DAYS
//   2) measure_due_at이 지난 글을 GSC로 재조회 → measured_ctr 기록
//   3) baseline vs measured 비교로 "효과 있었나"를 판정
//
// 측정을 21일 뒤로 미루는 이유: 구글 재크롤링·순위 재평가에 보통 2~3주가 걸리고,
// GSC 데이터 자체도 며칠 지연되므로 그 전에 재면 노이즈만 본다.

export const MEASURE_DELAY_DAYS = 21;

// CTR 변화가 이 값(퍼센트포인트) 미만이면 "변화 없음"으로 본다 (노이즈 컷).
const FLAT_THRESHOLD_POINTS = 0.1;

export type RewriteVerdict = "improved" | "declined" | "flat" | "pending" | "insufficient";

export interface RewriteEffectRow {
  baselineCtr: number | null;
  baselineImpressions: number;
  measuredCtr: number | null;
  measuredImpressions: number;
  measuredAt: string | null;
  measureDueAt: string | null;
}

export interface RewriteEffect {
  verdict: RewriteVerdict;
  deltaPoints: number | null; // (measured - baseline) * 100, 퍼센트포인트
  label: string; // 사람이 읽을 한 줄
}

// 측정 시점이 됐는지 (due가 없으면 false). nowIso는 테스트 주입용.
export function isMeasurementDue(measureDueAt: string | null, measuredAt: string | null, nowIso: string): boolean {
  if (!measureDueAt) return false;
  if (measuredAt) return false; // 이미 측정함
  return measureDueAt <= nowIso;
}

// baseline 대비 measured로 효과를 판정한다.
export function evaluateRewriteEffect(row: RewriteEffectRow, nowIso: string): RewriteEffect {
  // 아직 측정 안 됨
  if (row.measuredAt === null || row.measuredCtr === null) {
    const due = row.measureDueAt && row.measureDueAt > nowIso;
    return {
      verdict: "pending",
      deltaPoints: null,
      label: due ? `측정 예정 (${row.measureDueAt!.slice(0, 10)})` : "측정 대기",
    };
  }
  // 노출이 너무 적으면 CTR이 무의미 (양쪽 합산 기준)
  if (row.baselineImpressions < 10 || row.measuredImpressions < 10) {
    return { verdict: "insufficient", deltaPoints: null, label: "노출 부족 — 판정 보류" };
  }
  if (row.baselineCtr === null) {
    return { verdict: "insufficient", deltaPoints: null, label: "기준 CTR 없음" };
  }
  const deltaPoints = (row.measuredCtr - row.baselineCtr) * 100;
  const rounded = Math.round(deltaPoints * 10) / 10;
  if (Math.abs(rounded) < FLAT_THRESHOLD_POINTS) {
    return { verdict: "flat", deltaPoints: rounded, label: "변화 거의 없음" };
  }
  if (rounded > 0) {
    return { verdict: "improved", deltaPoints: rounded, label: `CTR ${rounded.toFixed(1)}%p 상승` };
  }
  return { verdict: "declined", deltaPoints: rounded, label: `CTR ${Math.abs(rounded).toFixed(1)}%p 하락` };
}

// measure_due_at 계산: 기준 시각(보통 apply 완료 시각)에 MEASURE_DELAY_DAYS를 더한 ISO.
export function computeMeasureDueAt(fromIso: string, delayDays: number = MEASURE_DELAY_DAYS): string {
  const base = new Date(fromIso);
  base.setUTCDate(base.getUTCDate() + delayDays);
  return base.toISOString();
}
