import { NextResponse } from "next/server";
import { getActivePublishBatch } from "@/lib/publish-batch";

export async function GET() {
  return NextResponse.json({ batch: getActivePublishBatch() });
}
