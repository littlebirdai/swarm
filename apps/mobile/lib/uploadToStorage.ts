// Put a local file in Convex storage and get its id back.
//
// The phone always has a `file://` uri rather than bytes — the image picker
// hands one back, and so does the audio recorder — so every upload here is the
// same three steps: read the file into a blob, ask the server for a one-shot
// URL, POST it. It lived inline in the chat composer until the recorder
// needed the identical three steps for an m4a.

import { api } from "@codecast/convex/convex/_generated/api";
import type { ConvexReactClient } from "convex/react";

const UPLOAD_ATTEMPTS = 3;
const UPLOAD_BACKOFF_MS = 1000;

const retryable = (status: number) =>
  status >= 500 || status === 408 || status === 429;

export type UploadRetryOptions = {
  attempts?: number;
  backoffMs?: number;
};

async function readLocalBlob(uri: string): Promise<Blob | null> {
  try {
    const res = await fetch(uri);
    if (!res.ok) return null;
    return await res.blob();
  } catch {
    return null;
  }
}

/**
 * Upload the file at `uri`, resolving to its storage id.
 *
 * Never throws: it resolves to null instead. Every caller so far treats a
 * failed upload as a thing that cost the attachment and nothing else — the
 * message still sends, the recording still keeps its transcript — and a
 * rejection would make each of them write the same catch.
 */
export async function uploadUriToStorage(
  convex: ConvexReactClient,
  uri: string,
  mime: string,
  opts: UploadRetryOptions = {},
): Promise<string | null> {
  const attempts = opts.attempts ?? UPLOAD_ATTEMPTS;
  if (!(attempts > 0)) return null;
  const backoffMs = opts.backoffMs ?? UPLOAD_BACKOFF_MS;
  const blob = await readLocalBlob(uri);
  if (!blob) return null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const uploadUrl = await convex.mutation(api.images.generateUploadUrl, {});
      const res = await fetch(uploadUrl, {
        method: "POST",
        headers: { "Content-Type": mime },
        body: blob,
      });
      if (res.ok) {
        const body = (await res.json()) as { storageId?: unknown } | null;
        return typeof body?.storageId === "string" ? body.storageId : null;
      }
      if (!retryable(res.status)) return null;
    } catch {}
    if (attempt >= attempts) return null;
    const delayMs = backoffMs * attempt;
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return null;
}
