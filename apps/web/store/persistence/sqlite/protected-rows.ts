import { isConvexId } from "../../../lib/entityLinks";
import { WEB_COLLECTION_ID_KINDS } from "../../clientSyncRegistry";

export function pendingRowKey(key: string, kind?: string): string {
  const end = key.lastIndexOf(":");
  return kind === "field" && end > key.indexOf(":") ? key.slice(0, end) : key;
}

export function isProtectedRow(
  collection: string,
  id: string,
  row: unknown,
  journal: ReadonlySet<string>,
): boolean {
  const kind = WEB_COLLECTION_ID_KINDS.get(collection);
  if (!kind || collection === "removedRows") return false;
  if (
    journal.has(`${collection}:${id}`) ||
    (kind === "convex" && !isConvexId(id))
  )
    return true;
  if (
    collection !== "taskComments" &&
    collection !== "projectUpdates" &&
    collection !== "pageThreads"
  )
    return false;
  const comments = (row as { comments?: Array<{ _id?: unknown }> } | undefined)
    ?.comments;
  return (
    Array.isArray(comments) &&
    comments.some(({ _id }) => typeof _id === "string" && !isConvexId(_id))
  );
}
