import { notFound } from "next/navigation";
import { EditorClient } from "./EditorClient";
import { db } from "@/lib/db";

export default async function EditPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const draftId = Number(id);

  if (!Number.isInteger(draftId) || draftId <= 0) notFound();

  const draft = db().prepare("SELECT 1 FROM drafts WHERE id = ?").get(draftId);
  if (!draft) notFound();

  return <EditorClient id={String(draftId)} />;
}
