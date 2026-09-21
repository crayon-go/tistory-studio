// 클라이언트·서버 양쪽에서 공유하는 썸네일 타입.
// thumbnails.ts는 sharp 등 server-only 의존성을 import하므로 클라이언트에서 못 가져옴.
// 이 파일은 타입과 상수만 export → 클라이언트 번들에 안전하게 포함.

// azure-openai-2는 gpt-image-2로 생성된 기존 캐시 항목 호환용(2026-09-19 이후 신규 생성 없음).
export type ThumbSource = "azure-openai-1.5" | "azure-openai-2" | "azure-openai-2.5" | "legacy";

// 이미지 생성 기본/폴백 모델. 서버는 AZURE_OPENAI_DEPLOYMENT_25 / _15로 덮어쓸 수 있고,
// 여기 상수는 클라이언트(생성 전 뱃지)와 서버 기본값이 공유하는 이름이다.
export const PRIMARY_IMAGE_MODEL = "gpt-image-2.5-sunburst";
export const FALLBACK_IMAGE_MODEL = "gpt-image-1.5";

export interface ThumbnailVisualBrief {
  subject: string;
  readerPromise: string;
  composition: string;
  visualEvidence: string[];
  prohibited: string[];
  altText: string;
}

export interface ThumbnailValidation {
  passed: true;
  validatedAt: string;
  validatorVersion: string;
  sha256: string;
  format: "jpeg";
  width: 1536;
  height: 1024;
  orientation: 1;
  bytes: number;
  entropy: number;
  variance: number;
  ocr: {
    available: boolean;
    passed: boolean;
    text?: string;
    error?: string;
  };
}

export interface ThumbnailCandidate {
  id: string;
  source: ThumbSource;
  modelTag?: string; // "gpt-image-2.5-sunburst" / "gpt-image-1.5" — 실제 생성에 성공한 모델
  url: string;
  ext: "jpg";
  // 기본 모델(gpt-image-2.5)이 타임아웃/에러로 실패해 gpt-image-1.5로 생성한 경우 true.
  fallback?: boolean;
  fallbackReason?: string;
  contentHash: string;
  promptVersion: string;
  brief: ThumbnailVisualBrief;
  altText: string;
  validation: ThumbnailValidation;
}

// 본문 이미지 슬롯.
//
// 글당 1장(main)만 쓰던 시절에는 4,000~6,000자 글이 통째로 글덩어리였다 —
// 체류시간·이미지검색 유입에 불리하다. main은 첫 문단 뒤(= 티스토리 대표 이미지),
// body1·body2는 본문 H2 경계에, outro는 마지막 섹션 앞에 분산 배치한다.
// main만 필수이고 나머지는 실패해도 발행을 막지 않는다.
export type SlotKey = "main" | "body1" | "body2" | "outro";

// 본문 배치 순서 — 발행 시 이 순서대로 H2 경계에 삽입한다.
export const BODY_SLOT_ORDER: SlotKey[] = ["body1", "body2", "outro"];

// 대표 이미지 = 티스토리가 본문 첫 이미지를 자동으로 대표로 삼는다.
export const PRIMARY_SLOT: SlotKey = "main";

export interface SlotState {
  key: SlotKey;
  modelTag?: string;
  status: "pending" | "done" | "failed";
  candidate?: ThumbnailCandidate;
  error?: string;
  startedAt?: number;
}

export const SLOT_DEFAULTS: { key: SlotKey; modelTag?: string }[] = [
  { key: "main", modelTag: PRIMARY_IMAGE_MODEL },
  { key: "body1", modelTag: PRIMARY_IMAGE_MODEL },
  { key: "body2", modelTag: PRIMARY_IMAGE_MODEL },
  { key: "outro", modelTag: PRIMARY_IMAGE_MODEL },
];

// 검수 화면에서 슬롯이 본문 어디에 들어가는지 알려주는 라벨.
export const SLOT_LABELS: Record<SlotKey, string> = {
  main: "대표 (첫 문단 뒤)",
  body1: "삽화 1 (본문 전반)",
  body2: "삽화 2 (본문 중반)",
  outro: "삽화 3 (마무리)",
};
