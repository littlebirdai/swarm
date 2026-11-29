import { MOVE_FILES_COMMAND_TTL_MS } from "@codecast/daemon/daemonCommands";
import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";

export const MOVE_FILES_POLL_MS = 5_000;

type Head = Doc<"conversation_execution_heads">;
type Move = NonNullable<Head["device_move"]>;

export type MoveFilesState =
  | { kind: "ready"; projectPath: string }
  | { kind: "waiting" }
  | { kind: "failed"; reason: string };

export function moveNeedsFiles(
  move: Pick<Move, "forced" | "destination_device_id">,
  sourceDeviceId: string,
) {
  return (
    move.forced === undefined && move.destination_device_id !== sourceDeviceId
  );
}

function copiedPath(result: string | undefined): string | null {
  if (!result) return null;
  try {
    const parsed = JSON.parse(result) as { remote_path?: unknown };
    return typeof parsed.remote_path === "string" &&
      parsed.remote_path.startsWith("/")
      ? parsed.remote_path
      : null;
  } catch {
    return null;
  }
}

export async function moveFilesStep(
  ctx: Pick<MutationCtx, "db">,
  state: { head: Head; move: Move; source: Doc<"execution_bindings"> },
  now: number,
): Promise<MoveFilesState> {
  const { head, move, source } = state;
  const files = move.files;
  if (files?.project_path)
    return { kind: "ready", projectPath: files.project_path };
  if (!files && !moveNeedsFiles(move, source.owner_device_id))
    return { kind: "ready", projectPath: source.project_path };
  if (!files) {
    const commandId = await ctx.db.insert("daemon_commands", {
      user_id: source.owner_user_id,
      command: "move_files",
      args: JSON.stringify({
        conversation_id: head.conversation_id,
        move_id: move.move_id,
        project_path: source.project_path,
        to_device_id: move.destination_device_id,
        expires_at: now + MOVE_FILES_COMMAND_TTL_MS,
      }),
      created_at: now,
      target_device_id: source.owner_device_id,
    });
    await ctx.db.patch(head._id, {
      device_move: {
        ...move,
        files: { command_id: commandId, requested_at: now },
      },
      updated_at: now,
    });
    return { kind: "waiting" };
  }
  const command = await ctx.db.get(files.command_id);
  const unfinished = {
    kind: "failed",
    reason: "The files did not finish moving",
  } as const;
  if (command?.error === "expired_ttl") return unfinished;
  if (command?.error)
    return {
      kind: "failed",
      reason: `The files could not move: ${command.error}`,
    };
  if (command?.executed_at !== undefined) {
    const projectPath = copiedPath(command.result);
    if (!projectPath)
      return {
        kind: "failed",
        reason:
          "The files could not move: the source reported no destination folder",
      };
    await ctx.db.patch(head._id, {
      device_move: {
        ...move,
        files: { ...files, project_path: projectPath, copied_at: now },
      },
      updated_at: now,
    });
    return { kind: "waiting" };
  }
  if (now - files.requested_at >= MOVE_FILES_COMMAND_TTL_MS) return unfinished;
  return { kind: "waiting" };
}
