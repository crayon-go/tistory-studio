// 기존 발행 글의 "제목·메타(도입부)만" 교체하기 위한 순수 로직.
// 본문 전체(이미지 placeholder 포함)는 보존하고, 첫 텍스트 문단만 새 도입부로 바꾼다.
// Playwright와 분리해 단위 테스트가 가능하게 한다.

import { blogUrl } from "./blog-url";

// 티스토리 글 URL(…/123, …/m/123, 쿼리·해시 포함)에서 글 번호를 추출.
export function postIdFromUrl(url: string): number | null {
  const m = url.match(/\/(\d+)(?:[/?#]|$)/);
  return m ? Number(m[1]) : null;
}

// Unlike ID extraction, rewrite authorization requires the configured blog origin.
export function rewritePostIdFromUrl(value: string): number | null {
  try {
    const url = new URL(value);
    const configured = new URL(blogUrl());
    if (!["http:", "https:"].includes(url.protocol) || url.origin !== configured.origin ||
      url.username || url.password || configured.username || configured.password) return null;
    const match = url.pathname.match(/^\/(?:m\/)?([1-9]\d*)$/);
    const id = match ? Number(match[1]) : NaN;
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

// 본문에서 이미지 개수를 센다 — 티스토리 HTML 모드는 이미지를 [##_Image|...] placeholder
// 또는 <img>로 표현한다. 둘 다 합산.
export function countBodyImages(html: string): number {
  const placeholders = (html.match(/\[##_Image\|/g) ?? []).length;
  const imgTags = (html.match(/<img[\s>]/gi) ?? []).length;
  return placeholders + imgTags;
}

// 태그·이미지 placeholder를 제거한 순수 텍스트 길이 (문단이 '텍스트 문단'인지 판별용).
function textOnlyLength(inner: string): number {
  return inner
    .replace(/\[##_Image\|[\s\S]*?_##\]/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .trim().length;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export interface IntroReplaceResult {
  body: string;
  replaced: boolean; // 첫 문단을 실제로 교체했는지
  imagesBefore: number;
  imagesAfter: number;
}

// 본문 HTML 맨 앞에 연속으로 오는 <blockquote>(예: 옛 글의 TL;DR 인용 블록)를 제거한다.
// 티스토리가 본문 첫머리를 검색 스니펫으로 추출하는데, 선두 TL;DR이 스니펫을 오염시키는 경우
// 이를 걷어내기 위함. 선두의 공백/빈 <p>도 함께 정리하고, 첫 비-인용 블록을 만나면 멈춘다.
export function stripLeadingBlockquotes(bodyHtml: string): { body: string; removed: number } {
  let rest = bodyHtml;
  let removed = 0;
  for (;;) {
    const trimmed = rest.replace(/^(?:\s|<p>\s*<\/p>|<p>&nbsp;<\/p>)+/i, "");
    const m = trimmed.match(/^<blockquote\b[^>]*>[\s\S]*?<\/blockquote>/i);
    if (!m) {
      rest = trimmed;
      break;
    }
    rest = trimmed.slice(m[0].length);
    removed++;
  }
  if (removed === 0) return { body: bodyHtml, removed: 0 };
  return { body: rest.replace(/^\s+/, ""), removed };
}

// 글의 '도입부(맨 앞 리드 문단)'를 newIntro로 교체한다.
// 핵심: 교체 대상은 반드시 '첫 본문 헤딩(<h1>~<h6>) 이전'에 있는 리드 문단이어야 한다.
//   - 이렇게 해야 본문 중간 섹션의 문단을 잘못 건드리지 않는다(과거 버그: 리드 문단을
//     못 찾으면 글 한가운데 문단을 교체해버림).
//   - 리드 영역(첫 헤딩 이전)에 텍스트 문단이 있으면 그 문단을 교체.
//   - 리드 영역에 마땅한 문단이 없으면, 새 도입부를 '글 맨 앞'(선두 이미지 문단 다음)에
//     새 <p>로 삽입한다 → 항상 글 첫머리에 도입부가 오도록 보장.
export function replaceIntroParagraph(bodyHtmlRaw: string, newIntro: string): IntroReplaceResult {
  const imagesBefore = countBodyImages(bodyHtmlRaw);
  const intro = newIntro.trim();
  if (!intro) {
    return { body: bodyHtmlRaw, replaced: false, imagesBefore, imagesAfter: imagesBefore };
  }

  // 선두 TL;DR 등 인용 블록 제거 — 새 도입부가 그 역할을 대신하고, 티스토리 스니펫 오염을 막는다.
  // (정상 발행 흐름은 발행 전 stripLeadingSummary로 이미 제거하므로, 주로 옛 글에만 해당.)
  const bodyHtml = stripLeadingBlockquotes(bodyHtmlRaw).body;

  // 첫 본문 헤딩 위치 — 리드 영역의 경계. 헤딩이 없으면 본문 끝까지 리드 영역.
  const headingMatch = bodyHtml.match(/<h[1-6]\b[^>]*>/i);
  const leadZoneEnd = headingMatch ? (headingMatch.index ?? bodyHtml.length) : bodyHtml.length;

  const re = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(bodyHtml)) !== null) {
    // 리드 영역(첫 헤딩 이전)을 벗어나면 더 이상 교체 대상이 아님 — 중간 문단 보호.
    if (match.index >= leadZoneEnd) break;
    const [full, attrs, inner] = match;
    // 이미지 placeholder가 들어있는 문단은 건드리지 않는다 (대표이미지 위치 보존).
    if (/\[##_Image\|/.test(inner) || /<img[\s>]/i.test(inner)) continue;
    if (textOnlyLength(inner) < 15) continue;

    const replacement = `<p${attrs}>${escapeHtml(intro)}</p>`;
    const body = bodyHtml.slice(0, match.index) + replacement + bodyHtml.slice(match.index + full.length);
    return { body, replaced: true, imagesBefore, imagesAfter: countBodyImages(body) };
  }

  // 리드 영역에 교체할 텍스트 문단이 없음 → 글 맨 앞에 새 도입부 문단을 삽입.
  // 단, 선두에 이미지 문단(<p>[##_Image|...]</p>)이 있으면 그 다음에 넣어 대표이미지를 보존.
  const introBlock = `<p>${escapeHtml(intro)}</p>`;
  const leadingImage = bodyHtml.match(/^\s*<p\b[^>]*>\s*(?:\[##_Image\|[\s\S]*?_##\]|<img[\s>][\s\S]*?)<\/p>/i);
  let body: string;
  if (leadingImage) {
    const cut = (leadingImage.index ?? 0) + leadingImage[0].length;
    body = bodyHtml.slice(0, cut) + "\n" + introBlock + "\n" + bodyHtml.slice(cut);
  } else {
    body = introBlock + "\n" + bodyHtml;
  }
  return { body, replaced: true, imagesBefore, imagesAfter: countBodyImages(body) };
}

export interface EditSafetyInput {
  bodyBefore: string;
  bodyAfter: string;
  imagesBefore: number;
  imagesAfter: number;
}

// 저장 직전 안전성 검사. 위반 시 메시지 배열(비어있으면 통과)을 반환한다.
// 제목·도입부만 바꾸는 작업이므로 본문이 크게 줄거나 이미지가 사라지면 무언가 잘못된 것.
export function editSafetyViolations(input: EditSafetyInput): string[] {
  const violations: string[] = [];
  if (input.imagesAfter < input.imagesBefore) {
    violations.push(
      `이미지 손실 위험: ${input.imagesBefore}개 → ${input.imagesAfter}개`
    );
  }
  if (input.bodyBefore.length > 0 && input.bodyAfter.length < input.bodyBefore.length * 0.6) {
    violations.push(
      `본문이 비정상적으로 짧아짐: ${input.bodyBefore.length}자 → ${input.bodyAfter.length}자 (60% 미만)`
    );
  }
  if (input.bodyAfter.trim().length < 200) {
    violations.push(`본문이 너무 짧음(${input.bodyAfter.trim().length}자) — 로드 실패 가능성`);
  }
  return violations;
}
