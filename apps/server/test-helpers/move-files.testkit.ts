import type { Id } from "../convex/_generated/dataModel";
import type { serverTest } from "./database.testkit";

type Server = ReturnType<typeof serverTest>;

export const MOVED_PROJECT_PATH = "/remote/fixture";

export function filesCopied(
  t: Server,
  conversationId: Id<"conversations">,
  projectPath = MOVED_PROJECT_PATH,
) {
  return t.run(async ({ db }) => {
    const head = await db
      .query("conversation_execution_heads")
      .withIndex("by_conversation", (q) =>
        q.eq("conversation_id", conversationId),
      )
      .unique();
    const move = head?.device_move;
    if (!head || !move) throw new Error("Expected a recorded move");
    const now = Date.now();
    const commandId = await db.insert("daemon_commands", {
      user_id: head.owner_user_id,
      command: "move_files",
      created_at: now,
      executed_at: now,
      result: JSON.stringify({ remote_path: projectPath }),
    });
    await db.patch(head._id, {
      device_move: {
        ...move,
        files: {
          command_id: commandId,
          requested_at: now,
          project_path: projectPath,
          copied_at: now,
        },
      },
    });
  });
}

export function finishMoveFiles(
  t: Server,
  outcome: { remotePath?: string; error?: string } = {},
) {
  return t.run(async ({ db }) => {
    const commands = await db.query("daemon_commands").collect();
    const command = commands
      .filter((row) => row.command === "move_files" && !row.executed_at)
      .at(-1);
    if (!command) throw new Error("Expected a pending move_files command");
    await db.patch(command._id, {
      executed_at: Date.now(),
      ...(outcome.error
        ? { error: outcome.error }
        : {
            result: JSON.stringify({
              remote_path: outcome.remotePath ?? MOVED_PROJECT_PATH,
            }),
          }),
    });
    return command;
  });
}
