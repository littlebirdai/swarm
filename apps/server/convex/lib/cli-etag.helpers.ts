export function etagOf(value: unknown): string {
  const text = JSON.stringify(value) ?? "";
  let h1 = 0xdeadbeef ^ text.length;
  let h2 = 0x41c6ce57 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(36).padStart(7, "0")}${(h1 >>> 0)
    .toString(36)
    .padStart(7, "0")}`;
}

export function clampInt(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.floor(value), min), max);
}

export function answerWithEtag<T extends object>(
  payload: T,
  ifNoneMatch: string | undefined,
  unchangedShape: (payload: T) => T,
): T & { etag: string; unchanged?: true } {
  const etag = etagOf(payload);
  if (ifNoneMatch !== undefined && ifNoneMatch === etag)
    return { ...unchangedShape(payload), unchanged: true, etag };
  return { ...payload, etag };
}
