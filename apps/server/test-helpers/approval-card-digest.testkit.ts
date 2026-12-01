import type { Id } from "../convex/_generated/dataModel";
import { approvalCardPromptDigest } from "../convex/lib/approval-card-digest.rules";
import type { ServerTest } from "./database.testkit";

export async function cardPromptDigest(
  t: Pick<ServerTest, "run">,
  cardId: Id<"pending_permissions">,
) {
  const card = await t.run(({ db }) => db.get(cardId));
  if (!card) throw new Error(`No approval card ${cardId}`);
  return approvalCardPromptDigest(card);
}
