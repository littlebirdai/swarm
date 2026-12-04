import { persistenceWindowSlots } from "./persistence-slots";
import { ENGINE, engineWindowSlots } from "./engine-slots";
import { __removedRowsWindowBindings } from "../../removed-rows";
// The window slot registry (docs/architecture/multiplayer-sim-harness.md,
// section 3.3).
//
// In production every browser window runs its own copy of every module, so a
// module-level `let` or Map belongs to one window. The sim runs every window in
// one process, so each such binding is classified here:
//
//   window     saved after a window's turn and restored before its next one,
//              through the seam its module exports ({ get, set, fresh })
//   memo       a derived cache, dropped on every switch so no window reads a
//              result another window computed
//   transient  must be idle whenever the sim switches windows
//   { shared } one copy for the process is correct; the string says why
//
// windowSlots.guard.test.ts walks the import graph from the sim and fails on
// any top-level binding of apps/web/{store,hooks,lib} missing from this
// table, so it cannot drift the way the legacy REPLICA_KEYS list did.
//
// This file must stay loadable without the store: the guard imports the table
// and is not allowed to pay for (or run) the store's module body. So the seams
// are reached through a lazy require on first use, never a static import.

export type SlotClass = "window" | "memo" | "transient" | { shared: string };

const CONSTANT: SlotClass = {
  shared: "constant lookup set, never written after module load",
};
const DESKTOP: SlotClass = {
  shared:
    "desktop shell bridge; the sim has no shell, so it stays at its defaults",
};
const NO_REACT: SlotClass = {
  shared:
    "subscribers registered by mounted components; the sim mounts no React",
};
const IDB: SlotClass = {
  shared:
    "IndexedDB persistence: sim windows persist through their own _setIDBWrite tee, never idbCache",
};
const DISK_LEDGER: SlotClass = {
  shared:
    "disk-write ledger: syncTable writes it, only the IndexedDB writer and hydration read it, and the sim runs neither",
};
const OPEN_INTENT: SlotClass = {
  shared:
    "an open-beside intent set by a pointer gesture on a page; the sim makes none",
};
const DRAFTS: SlotClass = {
  shared: "compose draft debounce; the sim types no drafts",
};
const ANALYTICS: SlotClass = {
  shared: "analytics runtime; the sim never initializes analytics",
};
const NO_WARM: SlotClass = {
  shared:
    "message-page warming (warmVisibleSessions); sim windows mount the feeders without it",
};
const AUDIO: SlotClass = {
  shared: "audio output; bun has no AudioContext, so it stays null",
};
const IMAGE_URLS: SlotClass = {
  shared:
    "storage id to image URL cache: the mapping is immutable and production keeps it origin-wide (localStorage); the sim serves no storage",
};

export { ENGINE };

/** "<path under apps/web>:<binding>" to its class. */
export const WINDOW_SLOTS: Record<string, SlotClass> = {
  "../../packages/client-store/src/removed-rows.ts:localWindowId": "window",
  "../../packages/client-store/src/scope-write-context.ts:committed":
    "transient",
  "../../packages/client-store/src/cache-eviction.ts:current": "transient",
  "../../packages/client-store/src/replication-key-groups.ts:replicated":
    CONSTANT,
  "../../packages/client-store/src/replication-key-groups.ts:REPLICATION_CONTROL_KEYS":
    CONSTANT,
  "../../packages/client-store/src/follower-key-residency.ts:NO_JOURNAL":
    CONSTANT,
  "../../packages/client-store/src/follower-demand.ts:activeDemand": {
    shared:
      "a demand binds only in startSyncReplication, which the sim never calls; its devices wire the runtimes directly",
  },
  "../../packages/client-store/src/follower-demand.ts:claims": {
    shared:
      "key group claims come from mounted views and the sim mounts none, so every sim window reads the same empty map",
  },
  "../../packages/client-store/src/follower-demand.ts:claimListeners": {
    shared: "only a bound demand listens for claims, and the sim binds none",
  },
  "../../packages/client-store/src/doc-detail-cache.ts:detailCache": "window",
  // client-store/src/inbox-store.ts
  "../../packages/client-store/src/slices/client-state-slice.ts:FOLLOWED_UI_KEYS":
    {
      shared:
        "the ui keys a client only reads; the phone names them once at boot, a browser names none, so every sim window holds the same empty set",
    },
  "../../packages/client-store/src/inbox-authority.ts:authoritativeFor":
    "window",
  "../../packages/client-store/src/inbox-authority.ts:listeners": NO_REACT,
  "../../packages/client-store/src/inbox/state/held-overlay-facts.ts:_heldOverlayFacts":
    "window",
  "../../packages/client-store/src/inbox-store.ts:recentlyRequestedPendingMessages":
    "window",
  "../../packages/client-store/src/inbox-store.ts:resolvedSessionPreparations":
    "window",
  "../../packages/client-store/src/inbox-store.ts:recentThawTimer": "window",
  "../../packages/client-store/src/inbox-store.ts:_userMsgsProbed": "window",
  "../../packages/client-store/src/inbox-store.ts:_idbHydrating": "window",
  "../../packages/client-store/src/store-eviction.ts:openViews": NO_REACT,
  "../../packages/client-store/src/inbox-store.ts:hydrationEpoch": "window",
  // A server-deleted session the prune skipped while it was open: per-store hide state.
  "../../packages/client-store/src/inbox-store.ts:deferredDeletedSessions":
    "window",
  // The placement caches: each browser window keeps its own, and every key
  // checks that window's state refs, so they travel with the window and its
  // next turn may reuse them.
  "../../packages/client-store/src/inbox/view/inbox-membership.ts:_membershipKey":
    "window",
  "../../packages/client-store/src/inbox/view/inbox-membership.ts:_membershipVal":
    "window",
  "../../packages/client-store/src/inbox/view/inbox-visible.ts:_visibleMemo":
    "window",
  "../../packages/client-store/src/inbox/state/wake-signatures.ts:_pendingSendSigRef":
    "window",
  "../../packages/client-store/src/inbox/state/wake-signatures.ts:_pendingSendSig":
    "window",
  "../../packages/client-store/src/inbox/view/placement-model.ts:_placementDeadlineMemo":
    "window",
  "../../packages/client-store/src/inbox/view/placement-model.ts:_placedMemo":
    "window",
  // The retired field locks' acknowledgement times: each window acknowledges its own writes.
  "../../packages/client-store/src/inbox-store.ts:retiredAckTs": "window",
  // The dev parity check's throttle: one per window, as each browser window keeps its own.
  "../../packages/client-store/src/inbox/view/placement-model.ts:_lastParityCheckAt":
    "window",
  "../../packages/client-store/src/inbox-store.ts:_depChanges": {
    shared: "dev render census, read only from the console",
  },
  "lib/navRegistry.ts:BY_ID": CONSTANT,
  "lib/navRegistry.ts:BY_PATH": CONSTANT,
  "../../packages/client-store/src/inbox/view/inbox-membership.ts:KEEP_VISIBLE_OVERLAYS":
    CONSTANT,
  "../../packages/client-store/src/inbox/view/inbox-membership.ts:IN_FLIGHT_OVERLAYS":
    CONSTANT,
  "../../packages/client-store/src/inbox/view/inbox-membership.ts:EMPTY_TEAM_INBOX_IDS":
    CONSTANT,
  "../../packages/client-store/src/inbox-overlay-facts.ts:SESSIONS_STRIP_FIELD_SET":
    CONSTANT,
  "../../packages/client-store/src/inbox-overlay-facts.ts:INBOX_FACT_FIELD_SET":
    CONSTANT,
  "../../packages/client-store/src/inbox/state/held-overlay-facts.ts:SYNC_ACTIVITY_FIELDS":
    CONSTANT,
  "../../packages/client-store/src/inbox/state/pending-send.ts:EMPTY_PENDING_SEND_IDS":
    CONSTANT,
  "../../packages/client-store/src/live-artifacts-slice.ts:ROW_META": CONSTANT,
  "../../packages/client-store/src/slices/client-state-slice.ts:PER_DEVICE_UI_KEYS":
    CONSTANT,
  "../../packages/client-store/src/inbox/view/place-inbox-rows.ts:HELD_IN_NEW":
    CONSTANT,
  "../../packages/client-store/src/inbox/view/inbox-grouping.ts:QUIET_BUCKETS":
    CONSTANT,
  "../../packages/client-store/src/inbox/view/inbox-grouping.ts:SURFACED_PLAN_STATES":
    CONSTANT,

  // the rest of store/
  "../../packages/client-store/src/gesture-bridge.ts:sourceToken": "window",
  "../../packages/client-store/src/gesture-bridge.ts:channelFactory": {
    shared: "set once per realm by the sim's device bridge",
  },
  // The docs shots mode's offline Convex client: set only by lib/docsShots/install, which the sim never runs.
  "lib/docsShots/flag.ts:client": {
    shared:
      "the docs shots mode's offline Convex client; the sim never installs it, so it stays null",
  },
  "../../packages/client-hooks/src/inbox-warm.ts:renderedMemo": {
    shared:
      "keyed on the placements ref and the view inputs it was built from; another window's state has its own refs, so it misses and rebuilds",
  },
  "../../packages/client-store/src/work-projects.ts:memo": {
    shared:
      "keyed on the sessions, tasks and plans refs it was built from; another window's state has its own refs, so it misses and rebuilds",
  },
  "../../packages/client-store/src/view-nav.ts:pendingSource": "window",
  "../../packages/client-store/src/view-nav.ts:appliedNavCount": "window",
  // Whether this window opened fresh onto the feed home: read from its own address once.
  "../../packages/client-store/src/view-nav.ts:freshHomeLaunch": "window",
  "../../packages/client-store/src/view-nav.ts:navLog": {
    shared:
      "audit ring, persisted to the one origin-wide localStorage in production too",
  },
  "../../packages/client-store/src/view-nav.ts:navListeners": NO_REACT,
  "../../packages/client-hooks/src/write-log.ts:writeLog": {
    shared:
      "audit ring of sent writes, persisted to the one origin-wide localStorage in production too, like navLog",
  },
  "../../packages/client-hooks/src/write-log.ts:persistTimer": {
    shared: "the write audit ring's persist debounce; one ring, so one timer",
  },
  "../../packages/client-hooks/src/write-log.ts:lastInput": {
    shared:
      "the person's last key or pointer press, from a capture listener on the page; the sim presses nothing",
  },
  "../../packages/client-store/src/org-lens.ts:OPEN_GOAL": CONSTANT,
  "store/child-prompt-index.ts:childPrompts": "memo",
  "../../packages/client-store/src/sync-activity.ts:_lastApplyMono": "window",
  "../../packages/client-store/src/sync-activity.ts:_applySeq": "window",
  "../../packages/client-store/src/sync-transaction.ts:depth": "transient",
  "../../packages/client-store/src/sync-transaction.ts:deferred": "transient",
  "../../packages/client-store/src/sync-transaction.ts:deferredFanOut":
    "transient",
  "../../packages/client-store/src/sync-transaction.ts:timer": "transient",
  "../../packages/client-store/src/sync-replication.ts:running": {
    shared:
      "the sim never calls startSyncReplication; devices wire the runtime directly",
  },
  "../../packages/client-hooks/src/use-query-no-throw.ts:remembered": "memo",
  "../../packages/client-store/src/chat-selectors.ts:railCacheKey": "memo",
  "../../packages/client-store/src/chat-selectors.ts:railCacheValue": "memo",
  "../../packages/client-store/src/chat-slice.ts:dmOpensInFlight": {
    shared:
      "keyed by stub ids minted from the window's own seeded stream, so windows never collide",
  },
  "../../packages/client-store/src/chat-slice.ts:sentWaiters": {
    shared:
      "keyed by the client id a window mints for its own hand-off send, so windows never collide",
  },
  "../../packages/client-store/src/chat-slice.ts:settledSends": {
    shared:
      "keyed by the client id a window mints for its own hand-off send, so windows never collide",
  },
  "../../packages/client-store/src/org-slice.ts:intentSeq": {
    shared:
      "process-wide counter: ids stay unique across windows and no window reads another's value",
  },
  "../../packages/client-store/src/org-slice.ts:NO_REVERT_TREE_KINDS": CONSTANT,
  "../../packages/persistence/src/pending-message-journal.ts:sequence": {
    shared: "process-wide counter: journal stamps stay unique across windows",
  },
  "../../packages/client-store/src/stage-split.ts:idCounter": {
    shared: "process-wide counter: pane ids stay unique across windows",
  },
  "../../packages/client-store/src/store-listener-census.ts:liveListenerCount":
    {
      shared: "dev listener census, read only from the console",
    },
  "store/persistence/db.ts:upgradeBlockedListener": IDB,
  "../../packages/client-store/src/persistence/hydration.ts:_hydrating": IDB,
  "store/persistence/db.ts:PERSISTENCE_AVAILABLE": IDB,
  "store/persistence/db.ts:dbEventsAttached": IDB,
  "store/persistence/db.ts:closeExpected": IDB,
  "store/persistence/schema.ts:META_KEYS": CONSTANT,
  ...persistenceWindowSlots(CONSTANT, IDB),
  "../../packages/client-hooks/src/use-sync-change-feed.ts:applyTally":
    "window",
  "../../packages/client-hooks/src/use-sync-change-feed.ts:flushTimer":
    "window",
  "../../packages/client-hooks/src/use-sync-change-feed.ts:sessions": "window",
  "../../packages/persistence/src/collection-diff.ts:authorizedDeletes":
    DISK_LEDGER,
  "store/cache-events.ts:REPORTED": CONSTANT,
  "../../packages/persistence/src/collection-diff.ts:snapshotDrops":
    DISK_LEDGER,
  "../../packages/persistence/src/collection-diff.ts:landedSnapshots":
    DISK_LEDGER,
  "../../packages/client-store/src/deferred-cache-policy.ts:HYDRATION_ON_READ_KEYS":
    CONSTANT,
  "../../packages/client-store/src/deferred-cache-policy.ts:deferredWindow":
    "window",
  "../../packages/client-store/src/client-sync-registry.ts:REPLICATED_COLLECTION_SET":
    CONSTANT,
  "../../packages/client-store/src/client-sync-registry.ts:REPLICATED_TABLE_SET":
    CONSTANT,
  "../../packages/client-store/src/client-sync-registry.ts:WEB_COLLECTION_KEYS":
    CONSTANT,
  "../../packages/client-store/src/client-sync-registry.ts:WEB_COLLECTION_ID_KINDS":
    CONSTANT,
  "../../packages/client-store/src/meeting-bots-slice.ts:MEETING_BOT_FINAL":
    CONSTANT,
  "../../packages/client-store/src/store-runtime.ts:runtime": {
    shared:
      "platform adapters configured once per process before the store loads; every sim window runs in the same process and platform",
  },
  "../../packages/client-store/src/store-runtime.ts:provided": {
    shared:
      "platform adapters a web module provides as it loads; every sim window runs in the same process and platform",
  },
  "../../packages/client-store/src/store-runtime.ts:configured": {
    shared:
      "explicit platform adapters passed to configureStoreRuntime; every sim window runs in the same process and platform",
  },
  "../../packages/client-store/src/store-persistence.ts:persistence": {
    shared:
      "the persistence adapter configured once per process before the store loads; every sim window runs in the same process and platform",
  },
  "../../packages/client-store/src/mutative-middleware.ts:MUST_DELIVER_ACTIONS":
    CONSTANT,
  "../../packages/client-store/src/mutative-middleware.ts:LEGACY_RECEIPT_ACTIONS":
    CONSTANT,
  "../../packages/client-store/src/mutative-middleware.ts:UNDO_IGNORE_KEYS":
    CONSTANT,
  "../../packages/client-store/src/mutative-middleware.ts:BRIDGED_FIELD_SET":
    CONSTANT,
  "../../packages/client-store/src/mutative-middleware.ts:undoStoreBinding": {
    shared:
      "set once as inboxStore loads; its functions read the store through the useInboxStore facade, so they reach the active window",
  },
  "../../packages/client-store/src/undo/on-revert.ts:hooks": {
    shared:
      "undo revert hooks registered once at module load (undoActions.ts); the one there animates a DOM row, and the sim has no DOM",
  },
  // Reached through the human actor's undo and redo (sim/actors.ts).
  "../../packages/client-store/src/mutative-middleware.ts:replayBridgeTs": {
    shared:
      "written by an undo replay's beforeReplay and read by its afterReplay in the same synchronous call, inside one window's turn",
  },
  "../../packages/client-store/src/undo/policies/work.ts:SECRET_CLEARS":
    CONSTANT,
  "store/undoStack.ts:liveEntryToasts": {
    shared: "ids of the undo toasts on screen; the sim renders no toasts",
  },

  ...engineWindowSlots(CONSTANT, NO_REACT),
  ...Object.fromEntries(
    [
      "snapshot",
      "lastSteadyFocus",
      "returnTo",
      "cardTookFocus",
      "trackedDoc",
      "flash",
      "listeners",
      "flashListeners",
    ].map((name) => [
      `lib/undoTimelineOpen.ts:${name}`,
      {
        shared:
          "the history timeline's open state and DOM focus bookkeeping; the sim never opens the timeline",
      },
    ]),
  ),
  "../../packages/client-store/src/sync-protocol.ts:OPTIONAL_INBOX_TIMESTAMPS":
    CONSTANT,
  "../../packages/client-store/src/workbench.ts:RESTORABLE_KINDS": CONSTANT,
  "../../packages/client-store/src/workbench.ts:MAY_FAIL_TO_MATERIALIZE":
    CONSTANT,
  "../../packages/client-store/src/workspace.ts:PERSISTABLE_KINDS": CONSTANT,

  // hooks/
  "../../packages/client-hooks/src/use-split-query.ts:held": {
    shared:
      "split-query transport cache, filled only by React feeders and recovery polls; the sim mounts neither",
  },
  "../../packages/client-hooks/src/use-split-query.ts:persistence": {
    shared:
      "the process's disk store for held split rows, set once at boot by the native app; web and the sim never set it",
  },
  "../../packages/client-hooks/src/use-split-query.ts:unsupported": {
    shared:
      "split-query transport memory of a server that rejects the split form; set only by React feeders, which the sim does not mount",
  },
  "../../packages/client-hooks/src/reconcile-crawl.ts:states": "window",
  "../../packages/client-hooks/src/use-bootstrap-collection.ts:done": "window",
  "../../packages/client-hooks/src/sync-wake.ts:listeners": NO_REACT,
  "../../packages/client-hooks/src/runtime.tsx:configuredRuntime": {
    shared:
      "platform adapters configured once at boot; every sim window runs on the same platform",
  },
  "../../packages/client-hooks/src/use-coarse-now.ts:_clocks": {
    shared:
      "shared coarse-tick subscribers; sim windows tick their digest comparer by hand and subscribe none",
  },
  "../../packages/client-hooks/src/inbox-warm.ts:lastPass": NO_WARM,
  "../../packages/client-hooks/src/inbox-warm.ts:loopRefs": NO_WARM,
  "../../packages/client-hooks/src/inbox-warm.ts:stopLoop": NO_WARM,
  "../../packages/client-hooks/src/use-storage-image-url.ts:urlCache":
    IMAGE_URLS,
  "../../packages/client-hooks/src/use-storage-image-url.ts:loadedSrcs":
    IMAGE_URLS,
  "../../packages/client-hooks/src/use-storage-image-url.ts:persistScheduled":
    IMAGE_URLS,
  "../../packages/client-hooks/src/use-storage-image-url.ts:pendingIds":
    IMAGE_URLS,
  "../../packages/client-hooks/src/use-storage-image-url.ts:waiters":
    IMAGE_URLS,
  "../../packages/client-hooks/src/use-storage-image-url.ts:flushScheduled":
    IMAGE_URLS,
  "../../packages/client-models/src/conversation-wake-signature.ts:LIVENESS_ONLY_CONV_FIELDS":
    CONSTANT,
  "../../packages/client-hooks/src/use-conversation-messages.ts:navIndexRequested":
    {
      shared:
        "the conversations whose prompt index a mounted view already asked for; the sim mounts no React, so it stays empty",
    },

  // lib/
  "../../packages/client-models/src/input-quiet.ts:lastInputAt": {
    shared:
      "the person's last keystroke, one keyboard for every window; the sim types nothing, so it never moves",
  },
  "../../packages/inbox/src/settings-sections.ts:pendingAnchor": {
    shared:
      "the fragment a clicked settings link carried, read once by the panel that opens; the sim clicks no links",
  },
  "lib/analytics.ts:runtime": ANALYTICS,
  "lib/analytics.ts:initPromise": ANALYTICS,
  "lib/analytics.ts:regulated": ANALYTICS,
  "lib/analytics.ts:replayRecorder": ANALYTICS,
  "lib/analytics.ts:stopReplayFrames": ANALYTICS,
  "lib/freezeAttribution.ts:frameListeners": ANALYTICS,
  "lib/freezeAttribution.ts:frameObserver": ANALYTICS,
  "lib/appWindowRegistry.ts:present": DESKTOP,
  "lib/appWindowRegistry.ts:channel": DESKTOP,
  "lib/appWindowRegistry.ts:installed": DESKTOP,
  "lib/appWindowRegistry.ts:announced": DESKTOP,
  "lib/appWindowRegistry.ts:watchers": DESKTOP,
  "lib/browserPane.ts:titles": {
    shared: "page titles a browser pane reports; the sim opens no pane",
  },
  "lib/browserPane.ts:listeners": NO_REACT,
  "lib/browserPane.ts:APP_HOSTS": CONSTANT,
  "lib/browserPane.ts:framingAnswers": {
    shared:
      "whether a site allows framing is decided by its own headers, the same answer for every window; the sim asks none",
  },
  "../../packages/client-hooks/src/recording-press.ts:presses": {
    shared:
      "a Record press's own dispatch state, written only by a press; the sim presses no Record, so it stays empty",
  },
  "../../packages/client-hooks/src/recording-press.ts:pressedRuns": {
    shared:
      "the recording runs a press started, written only by a press; the sim presses no Record, so it stays empty",
  },
  "../../packages/client-hooks/src/recording-press.ts:pressListeners": NO_REACT,
  "../../packages/sessions/src/follow-view.ts:surfaces": NO_REACT,
  "../../packages/sessions/src/follow-view.ts:surfaceListeners": NO_REACT,
  ...Object.fromEntries(
    ["previousQuery", "normalizedQuery", "queryTokens"].map((name) => [
      `../../packages/client-models/src/mention-ranking.ts:${name}`,
      {
        shared:
          "the last query's tokens, a pure function of the query string; no window state goes into it",
      },
    ]),
  ),
  "../../packages/client-models/src/tab-safe-path.ts:TAB_PATH_ACTIONS":
    CONSTANT,
  "../../packages/client-store/src/org-slice.ts:writeOptimisticMessage": {
    shared:
      "the store's optimistic message writer, bound once as the store module loads",
  },
  "../../packages/client-hooks/src/recording-press.ts:abandoned": {
    shared:
      "Record presses a person was told did not happen, written only by useRoomRecording; the sim presses no Record, so it stays empty",
  },
  "../../packages/client-models/src/chat-views.ts:knownAgents": {
    shared:
      "display-name fallback only; nothing an invariant compares reads it",
  },
  "lib/cuePlay.ts:shared": AUDIO,
  "lib/desktop.ts:shareCursorsUnsupported": DESKTOP,
  "lib/desktop.ts:lastDesktopInputAt": DESKTOP,
  "lib/desktop.ts:lastDesktopActivityAt": DESKTOP,
  "lib/desktop.ts:inputTrackerInstalled": DESKTOP,
  "lib/desktop.ts:windowRole": DESKTOP,
  "lib/windowRole.ts:shellShown": DESKTOP,
  "lib/windowRole.ts:warmSpareClaimed": DESKTOP,
  "lib/windowRole.ts:storeStartListeners": DESKTOP,
  "lib/windowRole.ts:shellVisibilityInstalled": DESKTOP,
  "lib/desktop.ts:windowRoleBridge": DESKTOP,
  "lib/desktop.ts:reportedWindowState": DESKTOP,
  "lib/desktop.ts:paneCapabilities": DESKTOP,
  "lib/desktop.ts:paneProbe": DESKTOP,
  "lib/desktop.ts:windowRoleWatchers": DESKTOP,
  "lib/desktop.ts:paneWatchers": DESKTOP,
  "lib/desktopApps.ts:placedByShell": DESKTOP,
  "lib/desktopHandoff.ts:IN_SHELL_ROOT_SEGMENTS": CONSTANT,
  "../../packages/client-hooks/src/dispatch-binding.ts:CALLER_REPORTED_ACTIONS":
    CONSTANT,
  "../../packages/client-hooks/src/dispatch-binding.ts:QUIET_ACTIONS": CONSTANT,
  "../../packages/client-hooks/src/image-byte-cache.ts:opaqueOrigins":
    IMAGE_URLS,
  "lib/inboxViewHistory.ts:applying": {
    shared:
      "true only inside a synchronous popstate re-apply, which the sim never drives",
  },
  "lib/notificationDelivery.ts:current": {
    shared: "browser notifications; the sim installs no delivery",
  },
  "lib/notificationDelivery.ts:resyncFocusHold": {
    shared: "browser notifications; the sim installs no delivery",
  },
  "lib/openIntent.ts:splitOpener": NO_REACT,
  "lib/openIntent.ts:intent": OPEN_INTENT,
  "lib/openIntent.ts:clearTimer": OPEN_INTENT,
  "lib/openIntent.ts:installs": NO_REACT,
  "lib/openIntent.ts:prewarmTabIds": {
    shared:
      "background tabs TabContent mounts hidden; read only by components, and the sim mounts no React",
  },
  "../../packages/client-models/src/pending-draft-writes.ts:exitHooked": DRAFTS,
  "../../packages/client-models/src/pending-draft-writes.ts:pending": DRAFTS,
  "lib/sounds.ts:ctx": AUDIO,
  "lib/sounds.ts:soundedAt": {
    shared: "arrival sound de-dupe; affects only whether a sound plays",
  },
  "../../packages/client-models/src/sync-log-cargo.ts:FACT_FIELDS": CONSTANT,
  "lib/tabRoutes.ts:NON_TAB_EXACT": CONSTANT,
  "../../packages/client-models/src/session-commands.ts:SESSION_COMMAND_ACTIONS":
    CONSTANT,
};

/** One window's `window` bindings, by file. Detached: nothing in it aliases a live binding. */
export type SlotSnapshot = Record<string, object>;

interface SlotSeam {
  get(): object;
  set(s: object): void;
  fresh(): object;
}

// Paths are relative to this file. `require` keeps the store off the module
// graph until a realm actually runs; the guard only reads the table.
function load<T>(id: string): T {
  return require(id) as T;
}

type InboxBindings =
  typeof import("../../inboxStore").__inboxStoreWindowBindings;
type InboxSlots = ReturnType<InboxBindings["get"]>;

// The inboxStore window bindings declared as const collections: set() refills
// them in place, and the store's own setter reassigns the rest. A binding
// missing here is never restored, which realm.selftest's round trip catches.
const INBOX_CONST_COLLECTIONS = [
  "recentlyRequestedPendingMessages",
  "resolvedSessionPreparations",
  "_userMsgsProbed",
  "_idbHydrating",
  "deferredDeletedSessions",
  "retiredAckTs",
] as const;

function inboxStoreSeam(b: InboxBindings): SlotSeam {
  const copy = (s: InboxSlots): InboxSlots => {
    const out: Record<string, unknown> = { ...s };
    for (const k of INBOX_CONST_COLLECTIONS) {
      const v = s[k] as Map<unknown, unknown> | Set<unknown>;
      out[k] = v instanceof Map ? new Map(v) : new Set(v);
    }
    return out as InboxSlots;
  };
  return {
    fresh: (): InboxSlots => ({
      recentlyRequestedPendingMessages: new Map(),
      resolvedSessionPreparations: new Map(),
      recentThawTimer: null,
      _userMsgsProbed: new Set(),
      _idbHydrating: new Map(),
      hydrationEpoch: 0,
      deferredDeletedSessions: new Set(),
      retiredAckTs: new Map(),
    }),
    get: () => copy(b.get()),
    set: (snap: object) => {
      const s = copy(snap as InboxSlots);
      const live = b.get();
      for (const k of INBOX_CONST_COLLECTIONS) {
        const target = live[k] as Map<unknown, unknown> | Set<unknown>;
        target.clear();
        for (const v of s[k] as Iterable<any>) {
          if (target instanceof Map) target.set(v[0], v[1]);
          else target.add(v);
        }
      }
      b.set(s);
    },
  };
}

const SEAMS: Record<string, () => SlotSeam> = {
  "../../packages/client-store/src/deferred-cache-policy.ts": () =>
    load<typeof import("../../deferred-cache-policy")>(
      "../../deferred-cache-policy",
    ).__deferredCacheSimSlots() as SlotSeam,
  "../../packages/client-store/src/doc-detail-cache.ts": () =>
    load<typeof import("../../doc-detail-cache")>(
      "../../doc-detail-cache",
    ).__detailCacheSimSlots() as SlotSeam,
  "../../packages/client-store/src/inbox-store.ts": () =>
    inboxStoreSeam(
      load<typeof import("../../inboxStore")>("../../inboxStore")
        .__inboxStoreWindowBindings,
    ),
  "../../packages/client-store/src/inbox/state/held-overlay-facts.ts": () =>
    load<typeof import("../../inbox/state/held-overlay-facts")>(
      "../../inbox/state/held-overlay-facts",
    ).__heldOverlayFactsWindowSlots() as SlotSeam,
  "../../packages/client-store/src/inbox/state/wake-signatures.ts": () =>
    load<typeof import("../../inbox/state/wake-signatures")>(
      "../../inbox/state/wake-signatures",
    ).__wakeSignaturesWindowSlots() as SlotSeam,
  "../../packages/client-store/src/inbox/view/inbox-membership.ts": () =>
    load<typeof import("../../inbox/view/inbox-membership")>(
      "../../inbox/view/inbox-membership",
    ).__inboxMembershipWindowSlots() as SlotSeam,
  "../../packages/client-store/src/inbox/view/inbox-visible.ts": () =>
    load<typeof import("../../inbox/view/inbox-visible")>(
      "../../inbox/view/inbox-visible",
    ).__inboxVisibleWindowSlots() as SlotSeam,
  "../../packages/client-store/src/inbox/view/placement-model.ts": () =>
    load<typeof import("../../inbox/view/placement-model")>(
      "../../inbox/view/placement-model",
    ).__placementModelWindowSlots() as SlotSeam,
  "../../packages/client-store/src/gesture-bridge.ts": () =>
    load<typeof import("../../gestureBridge")>(
      "../../gestureBridge",
    ).__gestureBridgeSimSlots() as SlotSeam,
  "../../packages/client-store/src/view-nav.ts": () =>
    load<typeof import("../../viewNav")>(
      "../../viewNav",
    ).__viewNavSimSlots() as SlotSeam,
  "../../packages/client-store/src/removed-rows.ts": () => ({
    get: () => ({ localWindowId: __removedRowsWindowBindings().get() }),
    set: (snap) =>
      __removedRowsWindowBindings().set(
        (snap as { localWindowId?: string }).localWindowId,
      ),
    fresh: () => ({ localWindowId: undefined }),
  }),
  [`${ENGINE}undoStack.ts`]: () =>
    load<typeof import("@platform/engine")>(
      "@platform/engine",
    ).__undoStackWindowSlots(),
  "../../packages/client-store/src/sync-activity.ts": () =>
    load<typeof import("../../syncActivity")>(
      "../../syncActivity",
    ).__syncActivitySimSlots() as SlotSeam,
  "../../packages/client-store/src/inbox-authority.ts": () =>
    load<typeof import("../../inbox-authority")>(
      "../../inbox-authority",
    ).__inboxAuthoritySimSlots() as SlotSeam,
  "../../packages/client-hooks/src/use-bootstrap-collection.ts": () =>
    load<typeof import("@codecast/client-hooks/use-bootstrap-collection")>(
      "@codecast/client-hooks/use-bootstrap-collection",
    ).__bootstrapSimSlots() as SlotSeam,
  "../../packages/client-hooks/src/use-sync-change-feed.ts": () =>
    load<typeof import("@codecast/client-hooks/use-sync-change-feed")>(
      "@codecast/client-hooks/use-sync-change-feed",
    ).__changeFeedSimSlots() as SlotSeam,
  "store/persistence/shared-outbox.ts": () =>
    load<typeof import("../../persistence/shared-outbox")>(
      "../../persistence/shared-outbox",
    ).sharedOutboxWindowSlots() as SlotSeam,
  "../../packages/client-hooks/src/reconcile-crawl.ts": () =>
    load<typeof import("@codecast/client-hooks/reconcile-crawl")>(
      "@codecast/client-hooks/reconcile-crawl",
    ).__reconcileCrawlSimSlots() as SlotSeam,
};

// Memo bindings, by file: each entry loads its module and returns the existing reset that drops them.
const MEMO_RESETS: Record<string, () => () => void> = {
  "store/child-prompt-index.ts": () =>
    load<typeof import("../../child-prompt-index")>("../../child-prompt-index")
      .resetChildPromptIndex,
  "../../packages/client-store/src/chat-selectors.ts": () =>
    load<typeof import("../../chatSelectors")>("../../chatSelectors")
      ._resetChatRailMemo,
  "../../packages/client-hooks/src/use-query-no-throw.ts": () =>
    load<
      typeof import("../../../../../packages/client-hooks/src/use-query-no-throw")
    >("../../../../../packages/client-hooks/src/use-query-no-throw")
      ._resetRememberedResults,
};

const fileOf = (key: string) => key.slice(0, key.lastIndexOf(":"));
const bindingOf = (key: string) => key.slice(key.lastIndexOf(":") + 1);

function keysOfClass(cls: "window" | "memo" | "transient"): string[] {
  return Object.keys(WINDOW_SLOTS).filter((k) => WINDOW_SLOTS[k] === cls);
}

/** Every file that holds a binding of `cls`, sorted. */
export function filesOfClass(cls: "window" | "memo" | "transient"): string[] {
  return [...new Set(keysOfClass(cls).map(fileOf))].sort();
}

let seams: Map<string, SlotSeam> | null = null;
// Built with the seams, since a realm resets memos and checks transients on every window switch.
let memoResets: (() => void)[] = [];
let syncTransaction: typeof import("../../syncTransaction") | null = null;

// Loads every seam once and checks it carries exactly the bindings the table
// calls `window` for its file, so a seam and the table cannot disagree.
function windowSeams(): Map<string, SlotSeam> {
  if (seams) return seams;
  const out = new Map<string, SlotSeam>();
  for (const file of filesOfClass("window")) {
    const make = SEAMS[file];
    if (!make)
      throw new Error(
        `sim slots: ${file} has window bindings but no seam in SEAMS (sim/window-slots.ts)`,
      );
    const seam = make();
    const want = keysOfClass("window")
      .filter((k) => fileOf(k) === file)
      .map(bindingOf)
      .sort();
    const have = Object.keys(seam.fresh()).sort();
    if (want.join() !== have.join()) {
      throw new Error(
        `sim slots: ${file} seam carries [${have.join(", ")}] but WINDOW_SLOTS lists [${want.join(", ")}] as window`,
      );
    }
    out.set(file, seam);
  }
  for (const file of Object.keys(SEAMS)) {
    if (!out.has(file))
      throw new Error(
        `sim slots: SEAMS has ${file}, which WINDOW_SLOTS gives no window binding`,
      );
  }
  for (const file of filesOfClass("memo")) {
    if (!MEMO_RESETS[file])
      throw new Error(
        `sim slots: ${file} has memo bindings but no reset in MEMO_RESETS (sim/window-slots.ts)`,
      );
  }
  memoResets = filesOfClass("memo").map((file) => MEMO_RESETS[file]());
  syncTransaction = load<typeof import("../../syncTransaction")>(
    "../../syncTransaction",
  );
  return (seams = out);
}

/** The live `window` bindings, detached. */
export function saveSlots(): SlotSnapshot {
  const snap: SlotSnapshot = {};
  for (const [file, seam] of windowSeams()) snap[file] = seam.get();
  return snap;
}

/** Loads a snapshot into the live bindings. */
export function restoreSlots(s: SlotSnapshot): void {
  for (const [file, seam] of windowSeams()) {
    if (!(file in s))
      throw new Error(`sim slots: snapshot has no entry for ${file}`);
    seam.set(s[file]);
  }
}

/** The bindings of a window that has not run yet. */
export function freshSlots(): SlotSnapshot {
  const snap: SlotSnapshot = {};
  for (const [file, seam] of windowSeams()) snap[file] = seam.fresh();
  return snap;
}

/** Drops every memo binding. */
export function resetMemos(): void {
  windowSeams();
  for (const reset of memoResets) reset();
}

/**
 * Publishes a fold the window's own writes left held (syncTransaction holds a
 * notification for one 33 ms frame). The sim models no frames, so a turn ends
 * with it published, while the window that produced it is still bound.
 */
export function settleTransients(): void {
  windowSeams();
  syncTransaction!.flushSyncPublishes();
}

/** Throws unless every transient binding is idle: a held publish belongs to the store that produced it. */
export function assertTransientIdle(): void {
  windowSeams();
  const eviction = load<typeof import("../../cache-eviction")>(
    "../../cache-eviction",
  );
  if (
    !syncTransaction!.__syncTransactionIdleForTests() ||
    !eviction.__cacheEvictionsIdleForTests()
  ) {
    throw new Error(
      `sim slots: a window switch found ${keysOfClass("transient").join(", ")} busy (a sync transaction open or a folded publish held)`,
    );
  }
}
