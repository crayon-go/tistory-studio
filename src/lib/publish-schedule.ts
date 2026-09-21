// 예약 발행 스케줄 계산 — 순수 함수 (Math.random 외 부수효과 없음).
//
// 규칙:
//   - 발행 시간대(window): 매일 07:00 ~ 21:00 (로컬 타임존, KST 가정)
//   - 하루 count개를 균등 분할한 슬롯에 1개씩, 슬롯 내 랜덤 시각 배정
//   - 내일부터 채우되, 이미 예약된 글이 차지한 슬롯은 건너뛰고 남는 슬롯에 이어 붙임
//     (하루에 count개를 초과하지 않음). 그 날이 다 차면 다음 날로 넘어감.
//
// 예시 (count=3, 오늘 1일):
//   - 기존 예약 없음, 5개 발행 → 2일 slot0/1/2, 3일 slot0/1
//   - 내일(2일)에 이미 1개 예약(slot0 차지), 2개 추가 발행 → 2일 slot1/2 부터 채움

import { topicPriority } from "./content-analysis";
import type { TopicRow } from "./topic-types";

const WINDOW_START_MIN = 7 * 60; // 07:00 = 420
const WINDOW_END_MIN = 21 * 60; // 21:00 = 1260
const WINDOW_SPAN_MIN = WINDOW_END_MIN - WINDOW_START_MIN; // 840

// computeSchedule에 넘기는 발행대기 항목 — topicPriority 계산에 필요한 필드 + 식별자.
export interface ReadyItem {
  draftId: number;
  topicId: number;
  title: string;
  keyword: string | null;
  difficulty: number;
  category: string;
}

export interface ScheduledAssignment {
  draftId: number;
  topicId: number;
  title: string;
  category: string;
  scheduledAt: Date;
  dayOffset: number; // 시작일 기준 0,1,2...
  slot: number; // 0-indexed 슬롯
}

export interface ScheduleOptions {
  excludeWeekends?: boolean;
}

// 로컬 타임존 자정 기준 Date를 만들고 dayOffset일·minuteOfDay분을 더한다.
function localDateAt(base: Date, dayOffset: number, minuteOfDay: number): Date {
  const d = new Date(
    base.getFullYear(),
    base.getMonth(),
    base.getDate() + dayOffset,
    0,
    0,
    0,
    0
  );
  d.setMinutes(d.getMinutes() + minuteOfDay);
  return d;
}

// 슬롯 i 내 랜덤 분(minute-of-day). slotSize 경계 '안쪽'에 가둔다.
// ⚠️ 반올림으로 다음 슬롯 경계를 넘으면 slotOfMinute가 slot+1로 오인해 재실행 시
//    슬롯 점유 판정이 어긋난다. 정수 분의 시작은 ceil, 상단은 미포함으로 제한한다.
function randomMinuteInSlot(slot: number, count: number): number {
  const slotSize = WINDOW_SPAN_MIN / count;
  const start = Math.ceil(WINDOW_START_MIN + slot * slotSize);
  // Only integer minutes inside the original half-open slot are eligible.
  const end = Math.ceil(WINDOW_START_MIN + (slot + 1) * slotSize);
  const offset = Math.min(Math.floor(Math.random() * (end - start)), end - start - 1);
  return start + Math.max(0, offset);
}

// minute-of-day가 어느 슬롯에 속하는지 (count 분할 기준). 범위 밖이면 가장 가까운 슬롯.
function slotOfMinute(minuteOfDay: number, count: number): number {
  const slotSize = WINDOW_SPAN_MIN / count;
  const rel = minuteOfDay - WINDOW_START_MIN;
  const slot = Math.floor(rel / slotSize);
  return Math.max(0, Math.min(count - 1, slot));
}

// 로컬 날짜 키 "YYYY-MM-DD"
function dayKey(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 발행대기 글들에 예약 일시를 배정.
 * 내일부터 시작해, 각 날짜에서 이미 예약된 슬롯을 건너뛰고 남는 슬롯을 채운다.
 * @param items 발행대기 글 목록
 * @param count 하루 발행 개수 (2~5)
 * @param existingScheduled 이미 예약된 글들의 일시 목록 (미래/과거 무관, 내부서 미래만 사용)
 * @param now 기준 현재 시각 (테스트 주입용; 기본 new Date())
 */
export function computeSchedule(
  items: ReadyItem[],
  count: number,
  existingScheduled: Date[],
  now: Date = new Date(),
  options: ScheduleOptions = {}
): ScheduledAssignment[] {
  if (items.length === 0 || !Number.isInteger(count) || count < 1 || count > WINDOW_SPAN_MIN) return [];

  // 정렬: 우선순위 desc, 동점 시 topicId asc. 이후 같은 카테고리 연속 배치를 완화한다.
  const sortedByPriority = [...items].sort((a, b) => {
    const pa = topicPriority({ status: "ready", difficulty: a.difficulty, keyword: a.keyword, title: a.title } as Pick<TopicRow, "status" | "difficulty" | "keyword" | "title">);
    const pb = topicPriority({ status: "ready", difficulty: b.difficulty, keyword: b.keyword, title: b.title } as Pick<TopicRow, "status" | "difficulty" | "keyword" | "title">);
    return pb - pa || a.topicId - b.topicId;
  });
  const sorted = spreadCategories(sortedByPriority);

  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);

  // 기존 예약을 날짜별 점유 슬롯 집합으로 변환 (내일 이후만, 그 이전은 무시).
  const usedSlots = new Map<string, Set<number>>();
  const dailyCounts = new Map<string, number>();
  for (const d of existingScheduled) {
    if (!Number.isFinite(d.getTime()) || d.getTime() < tomorrow.getTime()) continue;
    const key = dayKey(d);
    dailyCounts.set(key, (dailyCounts.get(key) ?? 0) + 1);
    const minute = d.getHours() * 60 + d.getMinutes();
    const slot = slotOfMinute(minute, count);
    if (!usedSlots.has(key)) usedSlots.set(key, new Set());
    usedSlots.get(key)!.add(slot);
  }

  const assignments: ScheduledAssignment[] = [];
  let dayOffset = 0; // tomorrow 기준
  let slot = 0;

  for (const item of sorted) {
    // 다음 빈 (날짜, 슬롯) 찾기 — 이미 점유된 슬롯·날짜를 건너뜀
    for (;;) {
      if (slot >= count) {
        dayOffset++;
        slot = 0;
      }
      const dayDate = new Date(
        tomorrow.getFullYear(),
        tomorrow.getMonth(),
        tomorrow.getDate() + dayOffset,
        0,
        0,
        0,
        0
      );
      if (options.excludeWeekends && isWeekend(dayDate)) {
        dayOffset++;
        slot = 0;
        continue;
      }
      const key = dayKey(dayDate);
      if ((dailyCounts.get(key) ?? 0) >= count) {
        dayOffset++;
        slot = 0;
        continue;
      }
      const used = usedSlots.get(key);
      if (used && used.has(slot)) {
        slot++; // 점유된 슬롯 건너뜀
        continue;
      }
      // 빈 슬롯 발견 — 배정
      const minuteOfDay = randomMinuteInSlot(slot, count);
      assignments.push({
        draftId: item.draftId,
        topicId: item.topicId,
        title: item.title,
        category: item.category,
        scheduledAt: localDateAt(tomorrow, dayOffset, minuteOfDay),
        dayOffset,
        slot,
      });
      dailyCounts.set(key, (dailyCounts.get(key) ?? 0) + 1);
      slot++;
      break;
    }
  }

  return assignments;
}

function isWeekend(date: Date): boolean {
  const day = date.getDay();
  return day === 0 || day === 6;
}

function spreadCategories(items: ReadyItem[]): ReadyItem[] {
  const remaining = [...items];
  const out: ReadyItem[] = [];
  while (remaining.length > 0) {
    const prev = out[out.length - 1];
    const idx = prev ? remaining.findIndex((item) => item.category !== prev.category) : 0;
    const pickIndex = idx >= 0 ? idx : 0;
    out.push(remaining.splice(pickIndex, 1)[0]);
  }
  return out;
}
