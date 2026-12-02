import type { BucketItem } from "../../slices/buckets-and-reads-slice";

export function sortLabels(buckets: Record<string, BucketItem>): BucketItem[] {
  return (Object.values(buckets) as BucketItem[])
    .filter((b) => !b.archived_at)
    .sort(
      (a, b) =>
        (a.sort_order ?? 0) - (b.sort_order ?? 0) ||
        a.name.localeCompare(b.name),
    );
}

const SORT_GAP = 1024;

export function computeReorderUpdates(
  ordered: BucketItem[],
  fromIndex: number,
  toIndex: number,
): Array<{ id: string; sort_order: number }> {
  if (fromIndex < 0 || fromIndex >= ordered.length) return [];
  const moved = ordered[fromIndex];
  const rest = ordered.filter((_, i) => i !== fromIndex);
  const finalIndex = Math.max(0, Math.min(toIndex, rest.length));
  const result = [
    ...rest.slice(0, finalIndex),
    moved,
    ...rest.slice(finalIndex),
  ];
  if (result.every((b, i) => b._id === ordered[i]._id)) return [];
  const needsInit = ordered.some((b) => typeof b.sort_order !== "number");
  if (!needsInit) {
    const before = result[finalIndex - 1]?.sort_order;
    const after = result[finalIndex + 1]?.sort_order;
    const newOrder =
      before == null
        ? (after as number) - SORT_GAP
        : after == null
          ? before + SORT_GAP
          : (before + after) / 2;
    if (
      Number.isFinite(newOrder) &&
      newOrder !== before &&
      newOrder !== after
    ) {
      return [{ id: moved._id, sort_order: newOrder }];
    }
  }
  return result.map((b, i) => ({ id: b._id, sort_order: (i + 1) * SORT_GAP }));
}

export type BucketFilterTerm = { id: string; exclude: boolean };

export type ProjectFilterTerm = BucketFilterTerm & { path: string | null };

export function toggleFilterTerm<T extends BucketFilterTerm>(
  head: T,
  extras: readonly T[],
  term: T,
): { head: T | null; extras: T[] } {
  if (head.id === term.id) {
    if (head.exclude === term.exclude) {
      const [next, ...rest] = extras;
      return { head: next ?? null, extras: rest };
    }
    return { head: term, extras: [...extras] };
  }
  const at = extras.findIndex((t) => t.id === term.id);
  if (at < 0) return { head, extras: [...extras, term] };
  if (extras[at].exclude === term.exclude)
    return { head, extras: extras.filter((t) => t.id !== term.id) };
  return { head, extras: extras.map((t) => (t.id === term.id ? term : t)) };
}

export function passesFilterTerms(
  terms: readonly BucketFilterTerm[] | undefined,
  id: string | undefined | readonly string[],
): boolean {
  if (!terms?.length) return true;

  const has = (termId: string) =>
    typeof id === "string" || id === undefined
      ? termId === id
      : id.includes(termId);
  let hasInclude = false;
  let matchedExclude = false;
  for (const term of terms) {
    if (!term.exclude) {
      hasInclude = true;
      if (has(term.id)) return true;
    } else if (has(term.id)) {
      matchedExclude = true;
    }
  }
  return hasInclude ? false : !matchedExclude;
}

const MANUAL_ORDER_GAP = 60_000;

export function computeManualSortKey(
  orderedKeys: number[],
  insertIndex: number,
): number {
  const before = orderedKeys[insertIndex - 1];
  const after = orderedKeys[insertIndex];
  if (before == null) return (after ?? 0) + MANUAL_ORDER_GAP;
  if (after == null) return before - MANUAL_ORDER_GAP;
  return (before + after) / 2;
}
