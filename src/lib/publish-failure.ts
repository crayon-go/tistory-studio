export type PublishFailureType =
  | "session"
  | "selector"
  | "image"
  | "schedule"
  | "network"
  | "editor"
  | "validation"
  | "unknown";

export interface PublishFailureGuide {
  type: PublishFailureType;
  label: string;
  nextAction: string;
  detail: string;
}

const FAILURE_GUIDES: Record<PublishFailureType, PublishFailureGuide> = {
  session: {
    type: "session",
    label: "세션",
    nextAction: "`npm run tistory:login`으로 로그인 세션을 다시 저장한 뒤 재시도하세요.",
    detail: "카카오/티스토리 로그인 쿠키가 만료되었거나 저장된 세션 파일을 읽지 못한 상태입니다.",
  },
  selector: {
    type: "selector",
    label: "셀렉터",
    nextAction: "`npm run tistory:inspect`로 현재 에디터 DOM을 덤프하고 `src/lib/tistory-publish.ts`의 SELECTORS를 갱신하세요.",
    detail: "티스토리 에디터 UI가 바뀌어 자동화가 찾는 버튼이나 입력란이 달라졌을 가능성이 큽니다.",
  },
  image: {
    type: "image",
    label: "이미지",
    nextAction: "대표 이미지 파일 생성 여부와 `~/.tistory-studio/thumbnails/<draftId>/main.jpg` 경로를 확인하세요.",
    detail: "파일 선택창, 이미지 업로드 버튼, 로컬 썸네일 파일 중 하나가 실패했습니다.",
  },
  schedule: {
    type: "schedule",
    label: "예약",
    nextAction: "예약 레이어의 날짜/시간 UI가 바뀌었는지 headful 모드로 확인하고 스케줄 슬롯을 다시 미리보기 하세요.",
    detail: "예약 날짜 또는 시간 선택 단계에서 실패했습니다.",
  },
  network: {
    type: "network",
    label: "네트워크",
    nextAction: "티스토리 접속 상태를 확인한 뒤 같은 작업을 재시도하세요. 반복되면 headful 모드에서 로딩 지연 지점을 확인하세요.",
    detail: "페이지 이동, fetch, 네트워크 타임아웃, 외부 연결 오류가 발생했습니다.",
  },
  editor: {
    type: "editor",
    label: "에디터",
    nextAction: "HTML 모드 전환과 본문 주입 단계의 진단 HTML/screenshot을 확인하세요.",
    detail: "CodeMirror 또는 HTML 모드 본문 입력 단계에서 실패했습니다.",
  },
  validation: {
    type: "validation",
    label: "품질검사",
    nextAction: "검수 화면에서 block 항목을 확인하세요. 자동 보정 가능한 구조 문제는 저장/재실행으로 해결됩니다.",
    detail: "대표 이미지, 카테고리, 본문 길이, H2 구조, TL;DR 잔존 등 발행하면 안 되는 품질 block이 발견되었습니다.",
  },
  unknown: {
    type: "unknown",
    label: "미분류",
    nextAction: "진단 metadata, screenshot, html 파일을 열어 실패 지점을 먼저 분류하세요.",
    detail: "현재 규칙으로는 실패 원인을 특정하지 못했습니다.",
  },
};

export function classifyPublishFailure(message: string): PublishFailureType {
  const text = message.toLowerCase();

  if (includesAny(text, ["세션", "session", "login", "로그인"])) return "session";
  if (includesAny(text, ["품질 block", "validation", "품질검사"])) return "validation";
  if (includesAny(text, ["이미지", "image", "filechooser", "파일 선택창"])) return "image";
  if (includesAny(text, ["예약", "reserve", "calendar", "캘린더", "날짜", "시간"])) return "schedule";
  if (includesAny(text, ["selector", "셀렉터", "요소를 찾지", "입력란을 찾지", "timeout", "waiting for"])) return "selector";
  if (includesAny(text, ["html 모드", "codemirror", "본문 주입", "editor"])) return "editor";
  if (includesAny(text, ["net::", "network", "econn", "fetch", "navigation", "연결"])) return "network";

  return "unknown";
}

export function publishFailureGuide(type: string | null | undefined): PublishFailureGuide {
  return FAILURE_GUIDES[normalizeFailureType(type)];
}

export function publishFailureGuides(): PublishFailureGuide[] {
  return ["session", "selector", "image", "schedule", "editor", "network", "validation", "unknown"].map((type) => FAILURE_GUIDES[type as PublishFailureType]);
}

function normalizeFailureType(type: string | null | undefined): PublishFailureType {
  return type && type in FAILURE_GUIDES ? (type as PublishFailureType) : "unknown";
}

function includesAny(text: string, needles: string[]): boolean {
  return needles.some((needle) => text.includes(needle));
}
