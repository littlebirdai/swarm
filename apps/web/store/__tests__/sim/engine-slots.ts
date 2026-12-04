import type { SlotClass } from "./window-slots";

/** The engine's source, as a path under apps/web (the vendored mirror). */
export const ENGINE = "../../platform/packages/engine/src/";

export function engineWindowSlots(
  constant: SlotClass,
  noReact: SlotClass,
): Record<string, SlotClass> {
  return {
    // The store's engine (@platform/engine, mirrored under platform/packages).
    // Each browser window keeps its own undo history: ⌘Z in one window never
    // reaches a gesture another window recorded.
    ...Object.fromEntries(
      [
        "undoStack",
        "redoStack",
        "history",
        "version",
        "snapshot",
        "suppressDepth",
        "refreshTarget",
        "groupDepth",
        "groupChildren",
        "groupToast",
        "groupExternals",
        "recordingHolds",
        "vanishedRuns",
        "pendingGestures",
        "detachedChildren",
      ].map((name) => [`${ENGINE}undoStack.ts:${name}`, "window" as SlotClass]),
    ),
    ...Object.fromEntries(
      [
        "keyboardWindowMs",
        "stackLimit",
        "historyLimit",
        "stampFields",
        "notifier",
      ].map((name) => [
        `${ENGINE}undoStack.ts:${name}`,
        {
          shared:
            "undo configuration and notifier, set once as the store loads",
        },
      ]),
    ),
    [`${ENGINE}undoStack.ts:idCounter`]: {
      shared:
        "process-wide counter: entry ids stay unique across windows and no window reads another's value",
    },
    [`${ENGINE}undoStack.ts:undoSeqCounter`]: {
      shared:
        "process-wide counter: sequence numbers only order one window's own entries, and a shared one still rises",
    },
    [`${ENGINE}undoStack.ts:listeners`]: noReact,
    [`${ENGINE}undoStack.ts:rekeyHooks`]: {
      shared: "rekey hooks registered once at module load",
    },
    [`${ENGINE}undoStack.ts:resetListeners`]: {
      shared: "reset listeners registered once at module load",
    },
    [`${ENGINE}undoStack.ts:rebaseHooks`]: {
      shared:
        "each window's controller registers one as its store loads; it rebases only the entries its own controller holds",
    },
    [`${ENGINE}syncProtocol.ts:lockIdCounter`]: {
      shared: "process-wide counter: lock ids stay unique across windows",
    },
    [`${ENGINE}wakeSig.ts:__refSeq`]: {
      shared: "process-wide counter: ref ids stay unique across windows",
    },
    [`${ENGINE}react.ts:_clocks`]: noReact,
    [`${ENGINE}case.ts:VERBATIM`]: constant,
  };
}
