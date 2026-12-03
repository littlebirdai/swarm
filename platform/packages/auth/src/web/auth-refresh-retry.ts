export type FetchToken = (args: { forceRefreshToken: boolean }) => Promise<string | null | undefined>;

export type RefreshAuthClient = {
  setAuth: (fetchToken: FetchToken, onChange?: (isAuthenticated: boolean) => void) => void;
  clearAuth: () => void;
};

export type RefreshRetryOptions = {
  inTransitFlag?: string;
};

const MIN_GAP_MS = 1000;
const MAX_DELAY_MS = 30_000;

export function isRefreshInTransit(error: unknown, options: RefreshRetryOptions = {}): boolean {
  if (options.inTransitFlag && (error as Record<string, unknown> | null)?.[options.inTransitFlag] === true)
    return true;
  if ((error as { name?: unknown } | null)?.name === "ConvexError") return false;
  const message = String((error as { message?: unknown } | null)?.message ?? error);
  return !/Server Error|Uncaught /.test(message);
}

function waitToRetry(
  attempt: number,
  lastAttemptAt: number,
  cancelled: () => boolean,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener("online", onOnline);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const onOnline = () => {
      clearTimeout(timer);
      timer = setTimeout(done, Math.max(0, lastAttemptAt + MIN_GAP_MS - Date.now()));
    };
    if (cancelled()) return resolve();
    signal.addEventListener("abort", done);
    window.addEventListener("online", onOnline);
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const backoff = Math.min(MAX_DELAY_MS, MIN_GAP_MS * 2 ** (attempt - 1));
    timer = setTimeout(done, backoff + Math.random() * 250);
  });
}

export function retryRefreshInTransit(
  fetchToken: FetchToken,
  signal: AbortSignal,
  options: RefreshRetryOptions = {},
): FetchToken {
  let lastToken: string | null | undefined;
  return async (args) => {
    if (!args.forceRefreshToken) {
      lastToken = await fetchToken(args);
      return lastToken;
    }
    for (let attempt = 1; ; attempt++) {
      if (signal.aborted) return null;
      const before = lastToken;
      const startedAt = Date.now();
      try {
        const token = await fetchToken(args);
        if (token == null || token !== before) {
          lastToken = token;
          return token;
        }
      } catch (error) {
        if (!isRefreshInTransit(error, options)) throw error;
      }
      await waitToRetry(attempt, startedAt, () => signal.aborted, signal);
    }
  };
}

const installed = new WeakSet<object>();

export function installRefreshRetry<C extends RefreshAuthClient>(client: C, options: RefreshRetryOptions = {}): C {
  if (installed.has(client)) return client;
  installed.add(client);
  const setAuth = client.setAuth.bind(client);
  const clearAuth = client.clearAuth.bind(client);
  let current = new AbortController();
  client.setAuth = (fetchToken, onChange) => {
    current.abort();
    current = new AbortController();
    setAuth(retryRefreshInTransit(fetchToken, current.signal, options), onChange);
  };
  client.clearAuth = () => {
    current.abort();
    clearAuth();
  };
  return client;
}
