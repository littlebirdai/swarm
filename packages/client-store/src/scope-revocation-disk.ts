import { useInboxStore } from "./inbox-store";
import { rowRevokedNow } from "./scope-revocation-gate";

export function revokedOnDisk(key: string, row: unknown): boolean {
  return rowRevokedNow(useInboxStore.getState(), key, row);
}
