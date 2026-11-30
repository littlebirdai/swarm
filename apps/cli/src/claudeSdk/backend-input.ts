import * as fs from "node:fs";
import * as path from "node:path";
import type { SdkImage } from "./protocol.js";

/** Image tags the daemon writes into a message for each attachment it downloaded: `[Image /path]`. */
const IMAGE_TAG = /\[Image (\/[^\]\s]+)\]/g;
const MEDIA_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/**
 * An image the API takes inline: 5 MB once base64-encoded. A bigger one (a phone photo) or a type
 * it does not take (HEIC) rides its tag alone, as on tmux, and Claude's Read tool opens and resizes it.
 */
const MAX_INLINE_IMAGE_BYTES = 3_500_000;

/** The images a message's tags name, read for the SDK. The text keeps the tags, as the tmux paste does. */
export function imagesFromTags(
  text: string,
  read: (p: string) => Buffer = (p) => fs.readFileSync(p),
): SdkImage[] {
  const out: SdkImage[] = [];
  for (const m of text.matchAll(IMAGE_TAG)) {
    const mediaType = MEDIA_TYPES[path.extname(m[1]).toLowerCase()];
    if (!mediaType) continue;
    try {
      const bytes = read(m[1]);
      if (bytes.length <= MAX_INLINE_IMAGE_BYTES)
        out.push({ mediaType, data: bytes.toString("base64") });
    } catch {}
  }
  return out;
}

/** `args` with `flag`'s occurrences replaced by `replacement` (a flag and its value); unchanged when it is empty. */
export function withFlags(
  args: string[],
  flag: string,
  replacement: string[],
): string[] {
  if (!replacement.length) return args;
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) {
      i++;
      continue;
    }
    if (args[i].startsWith(`${flag}=`)) continue;
    out.push(args[i]);
  }
  return [...out, ...replacement];
}
