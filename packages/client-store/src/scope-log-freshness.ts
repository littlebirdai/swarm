type LogWrite = { seq: number; writer: string | null };

export function createScopeLogFreshness(limit = 10_000) {
  let logApplySeq = 0;
  let maxDroppedSeq = 0;
  const lastLogApply = new Map<string, LogWrite>();
  return {
    sequence: () => logApplySeq,
    record(keys: Iterable<string>, writer: string) {
      const seq = ++logApplySeq;
      for (const key of keys) {
        lastLogApply.delete(key);
        lastLogApply.set(key, { seq, writer });
      }
      while (lastLogApply.size > limit) {
        const oldest = lastLogApply.keys().next();
        if (oldest.done) break;
        maxDroppedSeq = Math.max(
          maxDroppedSeq,
          lastLogApply.get(oldest.value)!.seq,
        );
        lastLogApply.delete(oldest.value);
      }
    },
    newer(key: string, start: number, writer?: string) {
      const entry = lastLogApply.get(key);
      return entry
        ? entry.seq > start && entry.writer !== writer
        : maxDroppedSeq > start;
    },
    reset() {
      lastLogApply.clear();
      logApplySeq = 0;
      maxDroppedSeq = 0;
    },
  };
}
