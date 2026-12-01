import Link from "next/link";
import type { RemovedRow } from "../store/removed-rows";

export function RemovedScopeRow({ entry }: { entry: RemovedRow }) {
  const title = entry.row.title ?? entry.row.name ?? entry.shortId;
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-4">
      {typeof title === "string" && <h1 className="text-sm">{title}</h1>}
      <p className="text-sm text-sol-text-dim" role="status">
        {entry.mark === "probing"
          ? "Checking this page's location"
          : entry.mark === "moved"
            ? "This page moved"
            : "This page was removed"}
      </p>
      {entry.movedTo && (
        <Link className="text-sm text-sol-blue" href={entry.movedTo}>
          Open in new location
        </Link>
      )}
    </div>
  );
}
