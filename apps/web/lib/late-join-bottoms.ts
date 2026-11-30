const MAX_REMEMBERED_BOTTOMS = 100;
const bottoms = new Map<string, number>();

export function rememberLateJoinBottom(
  conversationId: string,
  latestMessageAt: number,
): void {
  bottoms.delete(conversationId);
  bottoms.set(conversationId, latestMessageAt);
  if (bottoms.size > MAX_REMEMBERED_BOTTOMS) {
    const oldest = bottoms.keys().next().value;
    if (oldest !== undefined) bottoms.delete(oldest);
  }
}

export function forgetLateJoinBottom(conversationId: string): void {
  bottoms.delete(conversationId);
}

export function lateJoinBottomSeenAt(
  conversationId: string,
): number | undefined {
  return bottoms.get(conversationId);
}

export function clearLateJoinBottoms(): void {
  bottoms.clear();
}
