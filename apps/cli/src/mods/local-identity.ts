import crypto from "node:crypto";
import os from "node:os";

export function localHash(code: string): string {
  return crypto.createHash("sha256").update(code).digest("hex").slice(0, 16);
}

export function localDeviceName(): string {
  return os.hostname().replace(/\.local$/, "");
}
