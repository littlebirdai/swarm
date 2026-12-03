import type { OutboxEntry } from "@platform/engine";

export function outboxActionRowKeys(
  entry: Pick<OutboxEntry, "action" | "args">,
): string[] {
  const out: string[] = [];
  const args = entry.args;
  if (!Array.isArray(args)) return out;
  if (entry.action === "dispatchChatSend" && typeof args[2] === "string") {
    out.push(`chatMessages:${args[2]}`);
  } else if (
    (entry.action === "dispatchChatEdit" ||
      entry.action === "dispatchChatDelete") &&
    typeof args[0] === "string"
  ) {
    out.push(`chatMessages:${args[0]}`);
  } else if (
    entry.action === "createDoc" &&
    typeof args[0]?.client_key === "string"
  ) {
    out.push(`docs:${args[0].client_key}`);
  } else if (
    (entry.action === "archiveDoc" ||
      entry.action === "restoreArchivedDoc" ||
      entry.action === "pinDoc" ||
      entry.action === "moveDoc" ||
      entry.action === "updateDoc") &&
    typeof args[0] === "string"
  ) {
    out.push(`docs:${args[0]}`);
    if (entry.action === "updateDoc") out.push(`docDetails:${args[0]}`);
  } else if (
    entry.action === "createTask" &&
    typeof args[0]?.client_key === "string"
  ) {
    out.push(`tasks:${args[0].client_key}`);
  } else if (
    (entry.action === "updateTask" || entry.action === "updateTaskStatus") &&
    typeof args[0] === "string"
  ) {
    out.push(`tasks:${args[0]}`);
  } else if (
    entry.action === "createPlan" &&
    typeof args[0]?.client_key === "string"
  ) {
    out.push(`plans:${args[0].client_key}`);
  } else if (entry.action === "updatePlan" && typeof args[0] === "string") {
    out.push(`plans:${args[0]}`);
  }
  return out;
}
