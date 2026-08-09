import { NextResponse } from "next/server";
import { recoverStaleJobs } from "@/lib/jobs";

export async function POST() {
  const durable = recoverStaleJobs();
  return NextResponse.json({
    ok: true,
    requeued: durable.requeued,
    failed: durable.failed,
    durableCancelled: durable.cancelled,
  });
}
