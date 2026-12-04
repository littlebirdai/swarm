import { isVideoSrc, MEDIA_ORIGIN } from "@swarm/pages/castPlayer";

export const FALLBACK_CONVEX_URL = "https://convex.swarm.littlebird.ai";

const ABSOLUTE_HTTP_URL = /^https?:\/\/[^/?#\s]+(?:[/?#]\S*)?$/i;
const SRC_ORIGIN = /^(https?:\/\/[^/?#]+)(?:[/?#]|$)/i;

export function resolveConvexUrl(raw: unknown): string {
  return typeof raw === "string" && ABSOLUTE_HTTP_URL.test(raw)
    ? raw
    : FALLBACK_CONVEX_URL;
}

export function convexOrigin(convexUrl: string): string {
  return convexUrl.replace(/^(https?:\/\/[^/?#]+).*$/i, "$1").toLowerCase();
}

export function srcOrigin(src: string): string | null {
  const match = SRC_ORIGIN.exec(src);
  return match ? match[1]!.toLowerCase() : null;
}

export function isTrustedImageSrc(src: string, trustedOrigin: string): boolean {
  if (src.startsWith("data:")) return true;
  return srcOrigin(src) === trustedOrigin;
}

export function isTrustedVideoSrc(src: string, trustedOrigin: string): boolean {
  if (!isVideoSrc(src)) return false;
  const origin = srcOrigin(src);
  return origin === trustedOrigin || origin === MEDIA_ORIGIN;
}
