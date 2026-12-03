// short_id → row, memoized on the COLLECTION's identity. The store is a
// mutative draft, so a collection keeps its reference until one of its rows
// changes; the index is therefore built once per version and shared by every
// pill on screen, instead of each one scanning thousands of rows.
const shortIdIndexes = new WeakMap<object, Map<string, any>>();

function byShortId(
  collection: Record<string, any> | undefined | null,
): Map<string, any> | null {
  if (!collection) return null;
  const cached = shortIdIndexes.get(collection);
  if (cached) return cached;
  const index = new Map<string, any>();
  for (const id in collection) {
    if (!Object.hasOwn(collection, id)) continue;
    const row = collection[id];
    const sid = (row as any)?.short_id;
    if (typeof sid === "string") index.set(sid.toLowerCase(), row);
  }
  shortIdIndexes.set(collection, index);
  return index;
}

/** Look an id up in a collection by Convex id first, then by short id. */
export function lookup(
  collection: Record<string, any> | undefined | null,
  rawId: string,
): any {
  if (!collection) return undefined;
  return collection[rawId] ?? byShortId(collection)?.get(rawId.toLowerCase());
}
