import { RELAY_MAX_DRAFT_TEXT_BYTES } from "@codecast/relay-contract";

const MAX_PREVIEW_CHARS = 2000;
const encoder = new TextEncoder();

export function relayDraftText(text: string): string | null {
  let clipped = text.slice(0, MAX_PREVIEW_CHARS);
  while (
    encoder.encode(JSON.stringify(clipped)).length > RELAY_MAX_DRAFT_TEXT_BYTES
  )
    clipped = clipped.slice(0, Math.floor(clipped.length * 0.9));
  return clipped.trim() ? clipped : null;
}
