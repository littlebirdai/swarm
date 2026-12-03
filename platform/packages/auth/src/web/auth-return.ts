export const AUTH_RETURN_TTL_MS = 2 * 60_000;

const NOT_A_RETURN = /^\/(?:$|\?|#|welcome|login|signup|auth)/;

type Note = { path: string; at: number };

export type AuthReturn = {
  noteAuthLeave: (path: string, now?: number) => void;
  takeAuthReturn: (now?: number) => string | null;
};

export function createAuthReturn(opts: { storageKey: string; ttlMs?: number }): AuthReturn {
  const ttlMs = opts.ttlMs ?? AUTH_RETURN_TTL_MS;
  return {
    noteAuthLeave(path, now = Date.now()) {
      if (NOT_A_RETURN.test(path)) return;
      try {
        sessionStorage.setItem(opts.storageKey, JSON.stringify({ path, at: now } satisfies Note));
      } catch {
        return;
      }
    },
    takeAuthReturn(now = Date.now()) {
      let note: Note | null = null;
      try {
        const raw = sessionStorage.getItem(opts.storageKey);
        if (!raw) return null;
        sessionStorage.removeItem(opts.storageKey);
        note = JSON.parse(raw) as Note;
      } catch {
        return null;
      }
      if (!note || typeof note.path !== "string" || typeof note.at !== "number") return null;
      if (now - note.at > ttlMs || NOT_A_RETURN.test(note.path)) return null;
      return note.path;
    },
  };
}
