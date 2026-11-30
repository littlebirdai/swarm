export function shareRedemption(open: {
  kind: string | undefined;
  token: string | undefined;
  conversationId: string | undefined;
  signedIn: boolean;
}): string | null {
  return open.signedIn &&
    open.kind === "conversation" &&
    open.token &&
    open.conversationId
    ? open.token
    : null;
}
