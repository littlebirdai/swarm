import type { InboxStoreState } from "../store/inboxStore";
import type { ScopeCursor } from "../store/scope-commit";

export function setScopeCursor(
  state: InboxStoreState,
  scope: string,
  position: number | null,
): void {
  state.applyReplicatedScopeCursors({
    [scope]: position === null ? null : { position, v: 1 },
  });
}

export function scopeRecordFixture(cursors: Record<string, ScopeCursor>) {
  return { cursors, deferred: {} };
}
