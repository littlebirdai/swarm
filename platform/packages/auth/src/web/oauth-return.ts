export const OAUTH_STARTED_TTL_MS = 2 * 60 * 1000;

type FlagStore = Pick<Storage, "getItem" | "removeItem">;

export type OAuthStartFlag = {
  markOAuthStarted: (now?: number) => void;
  oauthJustFailed: (search?: string, now?: number, store?: FlagStore | null) => boolean;
};

export function createOAuthStartFlag(opts: { storageKey: string; ttlMs?: number }): OAuthStartFlag {
  const ttlMs = opts.ttlMs ?? OAUTH_STARTED_TTL_MS;
  return {
    markOAuthStarted(now = Date.now()) {
      try {
        sessionStorage.setItem(opts.storageKey, String(now));
      } catch {
        return;
      }
    },
    oauthJustFailed(
      search = typeof window === "undefined" ? "" : window.location.search,
      now = Date.now(),
      store = "sessionStorage" in globalThis ? sessionStorage : null,
    ) {
      if (new URLSearchParams(search).has("code")) return true;
      if (!store) return false;
      try {
        const started = Number(store.getItem(opts.storageKey));
        if (!started) return false;
        store.removeItem(opts.storageKey);
        return now - started < ttlMs;
      } catch {
        return false;
      }
    },
  };
}
