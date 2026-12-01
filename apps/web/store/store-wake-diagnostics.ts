export function installStoreWakeDiagnostics<Row extends { title?: string }>(
  readSessions: () => Record<string, Row>,
  sessionStructuralSig: (row: Row) => string,
  depChanges: Map<string, number>,
) {
  if (process.env.NODE_ENV === "production" || typeof window === "undefined")
    return;
  (window as any).__depChanges = (reset?: boolean) => {
    const out = [...depChanges.entries()].sort((a, b) => b[1] - a[1]);
    if (reset) depChanges.clear();
    return out;
  };
  let _sigSnap: Record<string, string> = {};
  (window as any).__sessionSigDiff = () => {
    const sessions = readSessions();
    const next: Record<string, string> = {};
    const changed: Array<{
      id: string;
      title?: string;
      diff: Array<[number, string, string]>;
    }> = [];
    for (const id in sessions) {
      const sig = sessionStructuralSig(sessions[id]);
      next[id] = sig;
      const prev = _sigSnap[id];
      if (prev !== undefined && prev !== sig) {
        const a = prev.split(","),
          b = sig.split(",");
        const diff: Array<[number, string, string]> = [];
        for (let i = 0; i < Math.max(a.length, b.length); i++)
          if (a[i] !== b[i]) diff.push([i, a[i], b[i]]);
        changed.push({
          id: id.slice(0, 7),
          title: sessions[id].title?.slice(0, 40),
          diff,
        });
      }
    }
    _sigSnap = next;
    return changed;
  };
}
