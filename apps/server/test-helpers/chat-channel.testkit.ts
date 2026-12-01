import type { Doc, Id } from "../convex/_generated/dataModel";
import type { DatabaseWriter } from "../convex/_generated/server";

type ChannelKind = Doc<"chat_channels">["kind"];

function channelWorkspace(team: string, id: string, kind: ChannelKind) {
  if (kind === "community") return "public";
  if (kind === "private" || kind === "dm") return `restricted:${team}:${id}`;
  return `team:${team}`;
}

export function channelFixture<
  T extends { _id: string; team_id: string; kind?: ChannelKind },
>(row: T) {
  return {
    ...row,
    workspace: channelWorkspace(row.team_id, row._id, row.kind),
  };
}

export async function seedChatChannel(
  db: DatabaseWriter,
  row: Omit<
    Doc<"chat_channels">,
    "_id" | "_creationTime" | "workspace" | "updated_at"
  > & { updated_at?: number },
): Promise<Id<"chat_channels">> {
  const id = await db.insert("chat_channels", {
    updated_at: row.created_at,
    ...row,
  });
  await db.patch(id, {
    workspace: channelWorkspace(row.team_id, id, row.kind),
  });
  return id;
}
