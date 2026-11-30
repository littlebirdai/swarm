// Where a sign-in or a sign-up sends the person afterwards: the `return_to`
// it was given, as URLSearchParams already decoded it (decoding it a second
// time sent a path holding a `%` to the wrong page, and a malformed one threw).
// Only a path on this site is followed; anything else goes to `fallback`.
const RETURN_BASE = "https://return-to.invalid";

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function staysOnSite(path: string): boolean {
  try {
    return new URL(path, RETURN_BASE).origin === RETURN_BASE;
  } catch {
    return false;
  }
}

const LEADING_ENCODED_SLASH = /^\/(?:%2f|%5c)/i;

export function safeReturnTo(
  raw: string | null | undefined,
  fallback: string,
): string {
  if (!raw || hasControlCharacter(raw) || raw.includes("\\")) return fallback;
  if (
    !raw.startsWith("/") ||
    raw.startsWith("//") ||
    LEADING_ENCODED_SLASH.test(raw)
  )
    return fallback;
  return staysOnSite(raw) ? raw : fallback;
}
