import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";

type Head = Pick<Doc<"sync_heads">, "_id" | "position"> & { floor?: number };
type HeadEvent =
  | { type: "advance"; now: number; count?: number }
  | { type: "retention"; floor: number }
  | { type: "reset"; now: number };

export async function headFor(db: DatabaseReader, scope: string) {
  return db
    .query("sync_heads")
    .withIndex("by_scope", (q) => q.eq("scope_key", scope))
    .unique();
}

export async function transitionSyncHead(
  db: DatabaseWriter,
  scope: string,
  head: Head | null,
  event: HeadEvent,
) {
  if (event.type === "retention") {
    if (!head) throw new Error("Retention requires a scope head");
    const floor = Math.min(event.floor, head.position);
    if (floor > (head.floor ?? 0)) await db.patch(head._id, { floor });
    return { id: head._id, position: head.position };
  }
  const position =
    (head?.position ?? 0) + (event.type === "advance" ? (event.count ?? 1) : 1);
  const fields = {
    position,
    updated_at: event.now,
    ...(event.type === "reset" ? { floor: position } : {}),
  };
  if (head) {
    await db.patch(head._id, fields);
    return { id: head._id, position };
  }
  const id = await db.insert("sync_heads", {
    scope_key: scope,
    floor: 0,
    ...fields,
  });
  return { id, position };
}
