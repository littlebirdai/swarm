import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";

export async function nestingSeatOwner(
  db: Pick<DatabaseReader, "get">,
  reportsTo: Doc<"org_roles">["reports_to"] | undefined,
): Promise<Id<"users"> | undefined> {
  for (let hop = 0; reportsTo && hop <= 10; hop++) {
    if (reportsTo.kind === "user") return reportsTo.user_id;
    reportsTo = (await db.get(reportsTo.role_id))?.reports_to;
  }
}
