import { api as _api } from "@codecast/convex/convex/_generated/api";
import {
  UPLOAD_ATTEMPTS,
  uploadToStorage,
} from "@codecast/network/upload-to-storage";

const api = _api as any;

type UploadHandle = { mutation: (fn: any, args: any) => Promise<any> };

export async function uploadBlobToStorage(
  convex: UploadHandle,
  blob: Blob,
  contentType?: string,
  attempts: number = UPLOAD_ATTEMPTS,
): Promise<string | null> {
  return uploadToStorage(
    () => convex.mutation(api.images.generateUploadUrl, {}),
    {
      body: blob,
      contentType: contentType || blob.type || "application/octet-stream",
    },
    { attempts },
  );
}
