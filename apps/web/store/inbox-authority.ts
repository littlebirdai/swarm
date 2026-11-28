let authoritativeFor: string | null = null;
const listeners = new Set<() => void>();

export function markInboxAuthoritative(principalId: string | null): void {
  if (!principalId || authoritativeFor === principalId) return;
  authoritativeFor = principalId;
  for (const listener of listeners) listener();
}

export function inboxAuthoritativeFor(): string | null {
  return authoritativeFor;
}

export function subscribeInboxAuthority(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function __inboxAuthoritySimSlots() {
  return {
    fresh: () => ({ authoritativeFor: null as string | null }),
    get: () => ({ authoritativeFor }),
    set: (slots: { authoritativeFor: string | null }) => {
      authoritativeFor = slots.authoritativeFor;
    },
  };
}
