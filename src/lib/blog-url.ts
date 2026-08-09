// 운영 대상 블로그 주소 — 반드시 TISTORY_BLOG_URL로 주입한다.
//
// 하드코딩 기본값을 두지 않는 이유: 이 저장소는 공개돼 있고, 기본값을 박아두면
// 저장소를 보는 사람에게 운영자의 블로그가 그대로 드러난다. 또 남의 환경에서
// 설정을 깜빡했을 때 엉뚱한 블로그로 요청이 나가는 사고를 막는다.
//
// 모듈 로드 시점이 아니라 **호출 시점**에 검사한다. 최상위 const로 굳히면
// 이 모듈을 스쳐 import하는 코드(테스트 포함)까지 전부 환경변수를 요구하게 된다.

let cached: { raw: string; normalized: string } | null = null;

/** 끝 슬래시를 뗀 블로그 주소. 미설정이면 throw. */
export function blogUrl(): string {
  const raw = process.env.TISTORY_BLOG_URL?.trim();
  if (!raw) {
    throw new Error(
      "TISTORY_BLOG_URL이 설정되지 않았습니다. .env.local에 운영할 블로그 주소를 넣으세요 (예: https://example.tistory.com)."
    );
  }
  // 환경변수는 런타임에 바뀔 수 있으므로(테스트가 갈아끼운다) 값이 같을 때만 캐시를 쓴다.
  if (cached?.raw === raw) return cached.normalized;
  const normalized = raw.replace(/\/+$/, "");
  cached = { raw, normalized };
  return normalized;
}

/** 블로그 호스트명(`example.tistory.com`). 쿠키·도메인 판정에 쓴다. */
export function blogHost(): string {
  return new URL(blogUrl()).host;
}
