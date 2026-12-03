// Put a local file in Convex storage and get its id back.
//
// The phone always has a `file://` uri rather than bytes — the image picker
// hands one back, and so does the audio recorder — so every upload here is the
// same three steps: read the file into a blob, ask the server for a one-shot
// URL, POST it. It lived inline in the chat composer until the recorder
// needed the identical three steps for an m4a.

import { api } from "@codecast/convex/convex/_generated/api";
import {
  uploadToStorage,
  type UploadRetryOptions,
} from "@codecast/network/upload-to-storage";
import type { ConvexReactClient } from "convex/react";

export type { UploadRetryOptions };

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
  if (!((opts.attempts ?? 1) > 0)) return null;
  const blob = await readLocalBlob(uri);
  if (!blob) return null;
  return uploadToStorage(
    () => convex.mutation(api.images.generateUploadUrl, {}),
    { body: blob, contentType: mime },
    opts,
  );
}
