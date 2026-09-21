import { NextResponse } from "next/server";
import { enqueuePublishBatch } from "@/lib/publish-batch";
import { checkWorkerFreshness } from "@/lib/worker-freshness";
import { harvestModeBlock } from "@/lib/harvest";

export async function POST() {
  // 실험 중 발행을 막는 이유는 비용이 아니라 계측이다 — 새 글이 섞이면
  // 세션당 가치의 변화가 '수익화 개선' 때문인지 '새 트래픽' 때문인지 갈라낼 수 없다.
  const blocked = harvestModeBlock("발행 배치 실행");
  if (blocked) return blocked;

  // 배치를 큐에 넣기 전에, 이 작업을 실제로 처리할 워커가 현재 코드로 돌고 있는지 확인한다.
  // 옛 워커가 조용히 옛 발행 경로를 타는 사고(2026-07-31)를 여기서 차단한다.
  const freshness = checkWorkerFreshness();
  if (freshness.state === "stale" || freshness.state === "not_running") {
    return NextResponse.json(
      { error: freshness.detail, code: `worker_${freshness.state}`, worker: freshness },
      { status: 409 }
    );
  }
  try {
    const result = await enqueuePublishBatch();
    return NextResponse.json(
      { batch: result.batch, inserted: result.inserted },
      { status: 202 }
    );
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 422 }
    );
  }
}
