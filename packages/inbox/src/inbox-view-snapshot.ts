export type InboxViewSnapshot = {
  bucket: string | null;
  project: string | null;
  projectPath: string | null;
  // Whether the active chip was in exclude mode ("everything but this").
  // Optional: entries pushed before this field existed restore as include.
  exclude?: boolean;
  // Shift-added label terms beyond the head chip (store extraBucketFilters),
  // each with its own polarity. Optional: older entries restore as none.
  extras?: Array<{ id: string; exclude: boolean }>;
  // Shift-added project terms beyond the head chip (store extraProjectFilters).
  projectExtras?: Array<{ id: string; path: string | null; exclude: boolean }>;
  mode: "grouped" | "recent" | "time" | "bucket";
};

// Elementwise: an extras list is ordered (click order), so order counts.
// Serves both axes — a project term's path is derived from its id, so id +
// polarity is the whole identity here too.
export function sameFilterExtras(
  a?: Array<{ id: string; exclude: boolean }>,
  b?: Array<{ id: string; exclude: boolean }>,
): boolean {
  const la = a ?? [],
    lb = b ?? [];
  return (
    la.length === lb.length &&
    la.every((t, i) => t.id === lb[i].id && !!t.exclude === !!lb[i].exclude)
  );
}

export function sameInboxView(
  a: InboxViewSnapshot,
  b: InboxViewSnapshot,
): boolean {
  return (
    a.bucket === b.bucket &&
    a.project === b.project &&
    !!a.exclude === !!b.exclude &&
    sameFilterExtras(a.extras, b.extras) &&
    sameFilterExtras(a.projectExtras, b.projectExtras) &&
    a.mode === b.mode
  );
}
