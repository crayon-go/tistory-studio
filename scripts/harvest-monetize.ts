// 수확 실험 — 이미 발행된 글에 인아티클 광고(및 선택적으로 제휴 CTA)를 소급 삽입한다.
//
// 현재는 공개 HTML의 광고 마크업을 조사하는 후보 조회 전용이다.
// 발행일만으로 광고 유무나 수익화를 단정하지 않으며 실제 계정 소유권은 별도로 확인한다.
//
// 실행:
//   npx tsx scripts/harvest-monetize.ts                     # 드라이런: 상위 후보와 예상 변경만 출력
//   npx tsx scripts/harvest-monetize.ts --limit=5            # 후보 5개만 검사
//   npx tsx scripts/harvest-monetize.ts --url=.../379        # 특정 글만 검사
// --apply는 기존 worker와 쓰기 잠금을 공유하기 전까지 실행을 거부한다.
//
// 설정 확인·GSC/공개 페이지 조회는 수행하지만 운영 본문은 수정하지 않는다.

import "../envConfig";

import {
  countAdsForSlot,
  insertAffiliateCta,
  insertRetroInArticleAds,
  type AffiliateCta,
} from "../src/lib/article-enhance";
import { getAdsenseConfig } from "../src/lib/db";
import { daysAgo, isAuthorized, queryGsc } from "../src/lib/gsc";
import { recordMonetized, selectHarvestTargets, type HarvestTarget } from "../src/lib/harvest";
import { postIdFromUrl } from "../src/lib/post-edit-rewrite";
import { userAgentTag } from "../src/lib/brand";
import { editPostMonetization } from "../src/lib/tistory-publish";

function arg(name: string): string | null {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}
const APPLY = process.argv.includes("--apply");
const LIMIT = Number(arg("limit") ?? 10);
const ONLY_URL = arg("url");
// 저장 클릭 뒤 카카오 캡차가 뜨는 계정이므로 기본은 브라우저를 띄운 채 사람이 푼다.
// --headless 는 캡차가 안 뜨는 상황을 확인했을 때만 쓴다.
const HEADFUL = !process.argv.includes("--headless");

async function fetchLiveHtml(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: { "User-Agent": userAgentTag() },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function loadTargets(): Promise<HarvestTarget[]> {
  if (ONLY_URL) {
    return [
      {
        page: ONLY_URL,
        clicks: 0,
        impressions: 0,
        ctr: 0,
        position: 0,
        publishedAt: null,
        adsExpected: false,
        monetized: null,
      },
    ];
  }
  if (!isAuthorized()) {
    throw new Error("GSC OAuth 미연결 — --url= 로 대상을 직접 지정하세요.");
  }
  const rows = await queryGsc({
    startDate: daysAgo(30),
    endDate: daysAgo(2),
    dimensions: ["page"],
    rowLimit: 200,
  });
  return selectHarvestTargets(
    rows.map((r) => ({
      page: r.keys[0] ?? "",
      clicks: r.clicks,
      impressions: r.impressions,
      ctr: r.ctr,
      position: r.position,
    })),
    LIMIT
  );
}

function ctaFromArgs(): AffiliateCta | null {
  const url = arg("cta-url");
  const label = arg("cta-label");
  if (!url || !label) return null;
  if (!ONLY_URL) {
    // 제휴 링크는 글의 맥락에 맞아야 한다. 여러 글에 같은 링크를 뿌리면
    // 관련성 없는 광고가 되고 수익도 신뢰도 둘 다 잃는다.
    throw new Error("제휴 CTA는 --url= 로 지정한 단일 글에만 넣을 수 있습니다.");
  }
  return { url, label, note: arg("cta-note") ?? undefined };
}

async function main() {
  // This standalone process has no worker lease/heartbeat lifecycle. A busy check
  // alone races with the worker, so refuse writes until it can own tistory.write.
  if (APPLY) {
    throw new Error("--apply는 현재 사용할 수 없습니다. 기존 발행 작업과 쓰기 잠금을 공유하도록 통합하기 전까지 운영 글 수정을 차단합니다.");
  }
  const cfg = getAdsenseConfig();
  if (!cfg) {
    throw new Error(
      "애드센스 설정(clientId/slotId)이 없습니다. ADSENSE_CLIENT_ID와 설정의 인아티클 slot을 먼저 확인하세요."
    );
  }
  const cta = ctaFromArgs();
  const targets = await loadTargets();
  console.log(
    `대상 ${targets.length}개 / slot=${cfg.slotId} / 모드=${APPLY ? "APPLY(실제 수정)" : "DRY-RUN"}\n`
  );
  if (APPLY) {
    console.log(
      HEADFUL
        ? "브라우저가 화면에 열립니다. 저장 중 카카오 캡차가 뜨면 직접 풀고 저장을 눌러주세요(최대 5분 대기).\n"
        : "⚠️ headless 모드 — 캡차가 뜨면 저장이 실패합니다.\n"
    );
  }

  let changed = 0;
  for (const [i, target] of targets.entries()) {
    const head = `[${i + 1}/${targets.length}] ${target.page} (클릭 ${target.clicks})`;
    const postId = postIdFromUrl(target.page);
    if (!postId) {
      console.log(`${head}\n  건너뜀: 글 번호를 URL에서 찾지 못함`);
      continue;
    }

    let live: string;
    try {
      live = await fetchLiveHtml(target.page);
    } catch (e) {
      console.log(`${head}\n  건너뜀: 페이지 조회 실패 (${e instanceof Error ? e.message : e})`);
      continue;
    }
    const adsBefore = countAdsForSlot(live, cfg.slotId);
    // 라이브 HTML은 스킨/헤더까지 포함하므로 삽입 위치 판단에는 쓰지 않는다.
    // 여기서는 "내 광고가 이미 있는가"만 본다. 실제 삽입은 에디터 본문에서 계산한다.
    if (adsBefore > 0) {
      console.log(`${head}\n  건너뜀: 이미 내 인아티클 광고 ${adsBefore}개 있음`);
      continue;
    }
    console.log(
      `${head}\n  발행일 ${target.publishedAt ?? "?"} / 내 광고 ${adsBefore}개 → 삽입 대상`
    );

    if (!APPLY) {
      changed += 1;
      continue;
    }

    const result = await editPostMonetization({
      postId,
      headful: HEADFUL,
      transform: (html) => {
        const ads = insertRetroInArticleAds(html, cfg);
        let out = ads.html;
        let ctaInserted = 0;
        if (cta) {
          const withCta = insertAffiliateCta(out, cta);
          out = withCta.html;
          ctaInserted = withCta.inserted;
        }
        return {
          html: out,
          detail: `광고 ${ads.inserted}개${ads.skipped ? `(skip:${ads.skipped})` : ""} / CTA ${ctaInserted}개`,
        };
      },
      onProgress: (label, pct) => console.log(`    ${pct}% ${label}`),
    });

    console.log(
      `  ${result.changed ? "저장 완료" : "변경 없음"} — ${result.detail} / 본문 ${result.bodyLenBefore}→${result.bodyLenAfter}자`
    );
    if (!result.changed) continue;

    // 저장했다고 끝내지 않는다 — 라이브 페이지에서 광고가 실제로 늘었는지 확인한다.
    // (티스토리 저장은 성공해도 스킨/필터 단계에서 <ins>가 사라지는 경우가 있다.)
    await new Promise((r) => setTimeout(r, 4000));
    let adsAfter = 0;
    try {
      adsAfter = countAdsForSlot(await fetchLiveHtml(target.page), cfg.slotId);
    } catch (e) {
      console.log(`  ⚠️ 검증 실패(재조회 오류): ${e instanceof Error ? e.message : e}`);
    }
    console.log(
      adsAfter > adsBefore
        ? `  ✅ 검증됨: 라이브 광고 ${adsBefore} → ${adsAfter}개`
        : `  ⚠️ 검증 실패: 라이브 광고가 ${adsAfter}개 — 스킨이 <ins>를 제거했는지 확인 필요`
    );

    recordMonetized({
      page: target.page,
      postId: String(postId),
      adsInserted: Math.max(0, adsAfter - adsBefore),
      ctaInserted: cta ? 1 : 0,
      detail: `${result.detail} / live ${adsBefore}→${adsAfter}`,
    });
    changed += 1;
  }

  console.log(
    `\n${APPLY ? "적용" : "적용 예정"} ${changed}개.` +
      (APPLY ? "" : " 후보 조회만 완료했습니다. --apply는 쓰기 잠금 통합 전까지 사용할 수 없습니다.")
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
