import { createHash } from "node:crypto";

export function claudeSendUuid(deliveryId: string): string {
  const h = createHash("sha256")
    .update(`codecast-owned-claude:${deliveryId}`)
    .digest("hex");
  const variant = ((parseInt(h[16]!, 16) & 3) | 8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
