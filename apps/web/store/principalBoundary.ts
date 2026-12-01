// What the store does at an account boundary. The tracker fires synchronously
// at the token write (this window's own) or the storage event (a sibling's),
// before React renders anything for the next account, and everything here
// that must beat that render is synchronous too.
import type { AuthPrincipalChange } from "@platform/auth/web";
import { authPrincipal } from "../lib/authPrincipal";
import { isWindowStoreActive } from "../lib/windowRole";
import { clearProtectedInboxMemory, rebootPersistence } from "./inboxStore";
import { registerTestReopen } from "./persistence/db";
import { stopSyncReplication } from "./sync-replication";

export function onAuthPrincipalChange({ next }: AuthPrincipalChange): void {
  if (!isWindowStoreActive()) return;
  stopSyncReplication();
  clearProtectedInboxMemory();
  if (next !== null) rebootPersistence();
}

let installed: (() => void) | null = null;
/** Subscribe the store to the window's principal tracker. Idempotent. */
export function installAuthPrincipalBoundary(): () => void {
  if (installed) return installed;
  const unsubscribe = authPrincipal.subscribe(onAuthPrincipalChange);
  installed = () => {
    unsubscribe();
    installed = null;
  };
  return installed;
}

export function uninstallAuthPrincipalBoundary(): void {
  installed?.();
}

registerTestReopen(uninstallAuthPrincipalBoundary);
