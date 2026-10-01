import Link from "next/link";
import type { TopicRow } from "@/lib/topic-types";

export function StudioCommandCenter({ topics }: { topics: TopicRow[] }) {
  const drafts = topics.filter((topic) => topic.draft_id).slice(0, 3);
  if (drafts.length === 0) return null;
  return (
    <section className="flex flex-wrap items-center gap-3 rounded-lg border border-zinc-200 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900">
      <h2 className="text-sm font-semibold text-red-700 dark:text-red-300">발행대기 전환 보류</h2>
      {drafts.map((topic) => (
        <Link key={topic.id} href={`/edit/${topic.draft_id}`} className="max-w-72 truncate rounded-md bg-zinc-50 px-3 py-1.5 text-sm text-zinc-700 hover:bg-zinc-100 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700">
          {topic.title}
        </Link>
      ))}
    </section>
  );
}
