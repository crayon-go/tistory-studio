// 네이버 색인 자동 요청 — IndexNow 프로토콜 (searchadvisor.naver.com/indexnow).
//
// 배경(감사 실측): 네이버 웹문서 색인률이 38%(41/109)에 그치는데, 발행 후 색인 요청은
// 구글(Indexing API)만 자동화돼 있었다. 네이버는 IndexNow를 공식 지원하므로 이를 쓴다.
//
// 준비 절차(1회, docs/manual-blog-setup.md 참조):
//   1) 임의의 영숫자 키(8~128자) 생성 → .env.local 에 NAVER_INDEXNOW_KEY=... 저장
//   2) 같은 내용의 텍스트 파일 `{key}.txt`를 티스토리 스킨 파일업로드로 올림
//      → https://{블로그}/images/{key}.txt 로 서빙됨 (키 소유 증명)
//   3) NAVER_INDEXNOW_KEY_LOCATION 에 그 URL 지정
//
// 구글 indexing.ts와 동일한 원칙: 실패해도 발행 흐름을 절대 막지 않는다 (완전 fail-safe).

const INDEXNOW_ENDPOINT = "https://searchadvisor.naver.com/indexnow";
const TIMEOUT = 8000;

export interface NaverIndexingResult {
  ok: boolean;
  skipped?: boolean; // 미설정 등으로 시도 자체를 건너뜀
  detail: string;
}

export function isNaverIndexingConfigured(): boolean {
  return Boolean(process.env.NAVER_INDEXNOW_KEY);
}

export async function requestNaverIndexing(urls: string[]): Promise<NaverIndexingResult> {
  const key = process.env.NAVER_INDEXNOW_KEY;
  if (!key) {
    return { ok: false, skipped: true, detail: "NAVER_INDEXNOW_KEY 미설정 — 건너뜀" };
  }
  const valid = urls.filter((u) => /^https?:\/\//.test(u));
  if (valid.length === 0) {
    return { ok: false, skipped: true, detail: "요청할 URL 없음" };
  }

  const host = new URL(valid[0]).host;
  const keyLocation =
    process.env.NAVER_INDEXNOW_KEY_LOCATION ?? `https://${host}/images/${key}.txt`;

  try {
    const res = await fetch(INDEXNOW_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      signal: AbortSignal.timeout(TIMEOUT),
      body: JSON.stringify({
        host,
        key,
        keyLocation,
        urlList: valid.slice(0, 100),
      }),
    });
    // IndexNow는 200(처리됨)/202(접수됨)를 성공으로 본다.
    if (res.ok || res.status === 202) {
      return { ok: true, detail: `IndexNow ${res.status} — ${valid.length}건 접수` };
    }
    const text = await res.text().catch(() => "");
    return { ok: false, detail: `IndexNow HTTP ${res.status} ${text.slice(0, 120)}` };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}
