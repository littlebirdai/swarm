export const UPLOAD_ATTEMPTS = 3;
export const UPLOAD_BACKOFF_MS = 1000;

export type UploadRetryOptions = {
  attempts?: number;
  backoffMs?: number;
};

export type UploadSource = {
  body: Blob;
  contentType: string;
};

export function isRetryableUploadStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

async function readStorageId(res: Response): Promise<string | null> {
  const body = (await res.json()) as { storageId?: unknown } | null;
  return typeof body?.storageId === "string" && body.storageId.length > 0
    ? body.storageId
    : null;
}

export async function uploadToStorage(
  mintUrl: () => Promise<string>,
  source: UploadSource,
  opts: UploadRetryOptions = {},
): Promise<string | null> {
  const attempts = opts.attempts ?? UPLOAD_ATTEMPTS;
  if (!(attempts > 0)) return null;
  const backoffMs = opts.backoffMs ?? UPLOAD_BACKOFF_MS;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const uploadUrl = await mintUrl();
      const res = await fetch(uploadUrl, {
        method: "POST",
        headers: { "Content-Type": source.contentType },
        body: source.body,
      });
      if (res.ok) return await readStorageId(res);
      if (!isRetryableUploadStatus(res.status)) return null;
    } catch {}
    if (attempt >= attempts) return null;
    const delayMs = backoffMs * attempt;
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return null;
}
