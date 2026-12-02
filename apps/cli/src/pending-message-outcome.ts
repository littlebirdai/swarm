export type PendingMessageOutcome =
  | "delivered"
  | "cancelled"
  | "stalled"
  | "open";

export async function pendingMessageOutcome(
  lookup: { getPendingMessageStatus(messageId: string): Promise<string> },
  messageId: string,
): Promise<PendingMessageOutcome> {
  try {
    const status = await lookup.getPendingMessageStatus(messageId);
    if (status === "failed" || status === "undeliverable") return "stalled";
    return status === "delivered"
      ? "delivered"
      : status === "cancelled"
        ? "cancelled"
        : "open";
  } catch (error) {
    if (/Message not found/.test(String(error))) return "delivered";
    throw error;
  }
}
