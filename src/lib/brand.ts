// 블로그 브랜드명·필명 — 환경변수로 주입한다.
//
// 하드코딩하지 않는 이유: 이 저장소는 공개 예정이고, 브랜드명이 박혀 있으면
// 저장소 → 블로그 → 운영자를 잇는 추적 경로가 생긴다. 워터마크·프롬프트·
// User-Agent 세 곳에 모두 들어가므로 한 군데서 관리한다.
//
// blogUrl()과 달리 미설정 시 throw하지 않고 중립 기본값을 쓴다. 블로그 주소가
// 틀리면 엉뚱한 곳에 글이 올라가지만(치명적), 브랜드명이 비면 워터마크 문구만
// 일반적인 값이 된다(경미). 이미지 생성 전체를 실패시키는 게 더 나쁘다.

const DEFAULT_BRAND = "AI Tech Blog";
const DEFAULT_AUTHOR = "Editor";

/** 블로그 브랜드명. 워터마크·생성 프롬프트에 쓴다. */
export function blogBrand(): string {
  return process.env.TISTORY_BLOG_BRAND?.trim() || DEFAULT_BRAND;
}

/** 글쓴이 필명(byline). 본명이 아닌 공개용 이름이어야 한다. */
export function authorName(): string {
  return process.env.TISTORY_AUTHOR_NAME?.trim() || DEFAULT_AUTHOR;
}

/**
 * 외부 요청용 User-Agent 토큰.
 * 브랜드명에서 영숫자만 남긴다 — UA 헤더에 한글·공백이 들어가면
 * 서버에 따라 요청이 거부되거나 인코딩이 깨진다.
 */
export function userAgentTag(): string {
  const slug = blogBrand().replace(/[^A-Za-z0-9]/g, "");
  return `${slug || "Tistory"}Studio/1.0`;
}
