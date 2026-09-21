// 발행 HTML 후처리 — 목차(TOC) 삽입 + 인아티클 애드센스 광고 삽입.
//
// 전제: mdToHtml이 본문 섹션을 <h3 id="..."> 로 렌더한다 (제목 h2 아래 계층).
// 두 기능 모두 섹션 헤딩 개수 기반이라, 헤딩이 적은 글에는 자동으로 생략된다.

import { getArticleHtmlSections, insertArticleAdBlock } from "./article-layout";

const TOC_BOX_STYLE =
  "background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:16px 20px;margin:20px 0;font-size:14.5px;line-height:1.9;";
const TOC_TITLE_STYLE = "font-weight:700;color:#0f172a;margin-bottom:6px;";
const TOC_LINK_STYLE = "color:#334155;text-decoration:none;";

// 본문 섹션 헤딩(h3 + 앵커 id) 추출
function extractSectionHeadings(html: string): { id: string; text: string; index: number }[] {
  return getArticleHtmlSections(html).filter((section) => section.id);
}

// 이미 발행된 옛 글의 섹션 헤딩 추출 — 앵커 id가 없고 레벨도 h2인 글이 있다.
// (2026-07 이전 발행분은 mdToHtml이 섹션을 <h2>로 렌더했고 id를 붙이지 않았다.)
// 그래서 소급 삽입 경로만 이 느슨한 추출기를 쓴다. 발행 경로(insertToc/insertInArticleAds)는
// 기존 동작을 그대로 유지해야 하므로 위의 엄격한 추출기를 계속 쓴다.
function extractAnyHeadings(html: string): { text: string; index: number }[] {
  const out: { text: string; index: number }[] = [];
  const re = /<h([23])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    out.push({ text: m[2].replace(/<[^>]+>/g, "").trim(), index: m.index });
  }
  return out.sort((a, b) => a.index - b.index);
}

/**
 * 첫 번째 섹션 헤딩 앞에 목차 박스를 삽입.
 * 섹션이 4개 미만이면 목차가 과하므로 생략. '함께 보면 좋은 글'은 목차에서 제외.
 */
export function insertToc(html: string, minSections = 4): string {
  const headings = extractSectionHeadings(html).filter(
    (h) => !h.text.includes("함께 보면 좋은 글")
  );
  if (headings.length < minSections) return html;

  const items = headings
    .map((h) => `<li><a href="#${h.id}" style="${TOC_LINK_STYLE}">${h.text}</a></li>`)
    .join("");
  const toc = `<div style="${TOC_BOX_STYLE}"><div style="${TOC_TITLE_STYLE}">목차</div><ol style="margin:0;padding-left:20px;">${items}</ol></div>`;

  const first = headings[0];
  return html.slice(0, first.index) + toc + "\n" + html.slice(first.index);
}

export interface InArticleAdConfig {
  clientId: string; // ca-pub-XXXX
  slotId: string; // 인아티클 광고 유닛 slot
}

function adBlock(cfg: InArticleAdConfig): string {
  // 애드센스 공식 인아티클 코드. adsbygoogle.js는 페이지(스킨)에서 이미 로드됨.
  return [
    `<ins class="adsbygoogle" style="display:block; text-align:center;"`,
    ` data-ad-layout="in-article" data-ad-format="fluid"`,
    ` data-ad-client="${cfg.clientId}" data-ad-slot="${cfg.slotId}"></ins>`,
    `<script>(adsbygoogle = window.adsbygoogle || []).push({});</script>`,
  ].join("");
}

/**
 * 인아티클 광고 삽입 — 본문 중간 1개 + 마지막 섹션(마무리) 앞 1개.
 * - 중간: 섹션 수의 중간 지점 헤딩 "앞" (독자가 내용 한 덩어리를 읽은 뒤 광고를 만나도록)
 * - 하단: 마지막 콘텐츠 섹션 헤딩 "앞" ('함께 보면 좋은 글' 제외한 마지막)
 * - 섹션 3개 이하면 중간 1개만, 2개 이하면 삽입 안 함 (광고 과밀 방지)
 */
export function insertInArticleAds(html: string, cfg: InArticleAdConfig | null): string {
  if (!cfg || !cfg.clientId || !cfg.slotId) return html;

  return insertArticleAdBlock(html, adBlock(cfg));
}

// 중간·마지막 섹션 헤딩 앞에 광고 블록을 넣는다. 뒤에서부터 삽입해 index가 밀리지 않게 한다.
function insertAdsAtHeadings(html: string, ad: string, headingIndexes: number[]): string {
  const positions: number[] = [];
  const midIdx = Math.floor(headingIndexes.length / 2);
  positions.push(headingIndexes[midIdx]);
  if (headingIndexes.length >= 4) {
    const lastIdx = headingIndexes.length - 1;
    if (lastIdx !== midIdx) positions.push(headingIndexes[lastIdx]);
  }
  positions.sort((a, b) => b - a);

  let out = html;
  for (const pos of positions) {
    out = out.slice(0, pos) + ad + "\n" + out.slice(pos);
  }
  return out;
}

// ===== 수확 실험: 이미 발행된 글에 소급 적용하는 수익화 블록 =====

export type MonetizeSkipReason =
  | "no_config" // 애드센스 설정(clientId/slotId) 없음
  | "already" // 이미 같은 slot의 광고가 본문에 있음
  | "too_few_sections"; // 섹션 3개 미만 — 광고 과밀 방지

export interface MonetizeResult {
  html: string;
  inserted: number;
  skipped: MonetizeSkipReason | null;
}

// 본문에 특정 slot의 애드센스 유닛이 몇 개 있는지. 소급 삽입의 멱등성 판정에 쓴다.
export function countAdsForSlot(html: string, slotId: string): number {
  if (!slotId) return 0;
  const re = new RegExp(`data-ad-slot="${slotId.replace(/[^\w-]/g, "")}"`, "g");
  return (html.match(re) ?? []).length;
}

/**
 * 이미 발행된 글에 인아티클 광고를 소급 삽입한다.
 * 발행 경로와 다른 점 두 가지:
 *  - 옛 글은 헤딩이 <h2>이고 앵커 id가 없어서 느슨한 추출기를 쓴다.
 *  - 두 번 실행해도 광고가 늘지 않도록 같은 slot이 이미 있으면 건너뛴다(멱등).
 */
export function insertRetroInArticleAds(
  html: string,
  cfg: InArticleAdConfig | null
): MonetizeResult {
  if (!cfg || !cfg.clientId || !cfg.slotId) {
    return { html, inserted: 0, skipped: "no_config" };
  }
  if (countAdsForSlot(html, cfg.slotId) > 0) {
    return { html, inserted: 0, skipped: "already" };
  }
  const headings = extractAnyHeadings(html).filter(
    (h) => !h.text.includes("함께 보면 좋은 글")
  );
  if (headings.length < 3) {
    return { html, inserted: 0, skipped: "too_few_sections" };
  }
  const before = countAdsForSlot(html, cfg.slotId);
  const out = insertAdsAtHeadings(html, adBlock(cfg), headings.map((h) => h.index));
  return { html: out, inserted: countAdsForSlot(out, cfg.slotId) - before, skipped: null };
}

export interface AffiliateCta {
  label: string; // 버튼/링크에 보일 문구 (예: "아고다 실시간 최저가 확인")
  url: string; // 제휴 추적 링크
  note?: string; // 링크 위에 붙는 한 줄 설명
}

// 제휴 블록은 두 가지를 반드시 지킨다. 둘 중 하나라도 빠지면 정책 위반이다.
//  - 대가성 고지: 공정위 추천·보증 심사지침(경제적 이해관계 표시 의무)
//  - rel="nofollow sponsored": 유료 링크를 그냥 걸면 구글 링크스팸 정책 위반
export const AFFILIATE_DISCLOSURE =
  "이 글에는 제휴 링크가 포함되어 있으며, 링크를 통해 구매·예약이 발생하면 일정 수수료를 받을 수 있습니다.";

const CTA_MARKER = 'data-harvest-cta="1"';

export function affiliateCtaBlock(cta: AffiliateCta): string {
  const note = cta.note?.trim();
  return [
    `<div ${CTA_MARKER} style="border:1px solid #e2e8f0;border-left:4px solid #2563eb;border-radius:10px;padding:16px 20px;margin:24px 0;background:#f8fafc;">`,
    note ? `<p style="margin:0 0 10px;font-size:15px;color:#334155;">${escapeHtml(note)}</p>` : "",
    `<p style="margin:0 0 8px;font-weight:700;font-size:16px;">`,
    `<a href="${escapeAttr(cta.url)}" rel="nofollow sponsored noopener" target="_blank" style="color:#1d4ed8;">${escapeHtml(cta.label)} →</a>`,
    `</p>`,
    `<p style="margin:0;font-size:12.5px;color:#64748b;">${AFFILIATE_DISCLOSURE}</p>`,
    `</div>`,
  ]
    .filter(Boolean)
    .join("");
}

export function hasAffiliateCta(html: string): boolean {
  return html.includes(CTA_MARKER);
}

/**
 * 제휴 CTA를 첫 섹션 헤딩 앞(= 도입부 바로 뒤)에 넣는다.
 * 구매·예약 의도로 들어온 방문자는 글을 끝까지 읽지 않으므로 위쪽에 한 개만 둔다.
 * 헤딩이 없으면 본문 맨 끝에 붙인다. 이미 CTA가 있으면 건드리지 않는다(멱등).
 */
export function insertAffiliateCta(html: string, cta: AffiliateCta): MonetizeResult {
  if (hasAffiliateCta(html)) return { html, inserted: 0, skipped: "already" };
  if (!cta.url.trim() || !cta.label.trim()) return { html, inserted: 0, skipped: "no_config" };

  const block = affiliateCtaBlock(cta);
  const headings = extractAnyHeadings(html);
  if (headings.length === 0) {
    return { html: `${html.trimEnd()}\n${block}`, inserted: 1, skipped: null };
  }
  const at = headings[0].index;
  return { html: html.slice(0, at) + block + "\n" + html.slice(at), inserted: 1, skipped: null };
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, "&quot;");
}
