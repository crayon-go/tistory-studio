// 발행 HTML 후처리 — 목차(TOC) 삽입 + 인아티클 애드센스 광고 삽입.
//
// 전제: mdToHtml이 본문 섹션을 <h3 id="..."> 로 렌더한다 (제목 h2 아래 계층).
// 두 기능 모두 섹션 헤딩 개수 기반이라, 헤딩이 적은 글에는 자동으로 생략된다.

const TOC_BOX_STYLE =
  "background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:16px 20px;margin:20px 0;font-size:14.5px;line-height:1.9;";
const TOC_TITLE_STYLE = "font-weight:700;color:#0f172a;margin-bottom:6px;";
const TOC_LINK_STYLE = "color:#334155;text-decoration:none;";

// 본문 섹션 헤딩(h3 + 앵커 id) 추출
function extractSectionHeadings(html: string): { id: string; text: string; index: number }[] {
  const out: { id: string; text: string; index: number }[] = [];
  const re = /<h3 id="([^"]+)">([\s\S]*?)<\/h3>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const text = m[2].replace(/<[^>]+>/g, "").trim();
    out.push({ id: m[1], text, index: m.index });
  }
  return out;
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

  const headings = extractSectionHeadings(html).filter(
    (h) => !h.text.includes("함께 보면 좋은 글")
  );
  if (headings.length < 3) return html;

  const ad = adBlock(cfg);
  // 삽입 위치를 뒤에서부터 처리해야 index가 밀리지 않는다.
  const positions: number[] = [];
  const midIdx = Math.floor(headings.length / 2);
  positions.push(headings[midIdx].index);
  if (headings.length >= 4) {
    const lastIdx = headings.length - 1;
    if (lastIdx !== midIdx) positions.push(headings[lastIdx].index);
  }
  positions.sort((a, b) => b - a);

  let out = html;
  for (const pos of positions) {
    out = out.slice(0, pos) + ad + "\n" + out.slice(pos);
  }
  return out;
}
