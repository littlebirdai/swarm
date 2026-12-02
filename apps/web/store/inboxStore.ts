import { createApplyIncomingSyncRows } from "./sync-row-apply";
import {
  createSessionTriageSlice,
  type SessionTriageSlice,
} from "./slices/session-triage-slice";
import {
  createSessionMarksSlice,
  SESSION_MARKS_SYNC_OPTS,
  type SessionMarksSlice,
} from "./slices/session-marks-slice";
import {
  createConversationEditsSlice,
  type ConversationEditsSlice,
} from "./slices/conversation-edits-slice";
import {
  createMessageSendSlice,
  MESSAGE_SEND_SYNC_OPTS,
  type MessageSendSlice,
} from "./slices/message-send-slice";
import {
  createSessionCommandsSlice,
  type SessionCommandsSlice,
} from "./slices/session-commands-slice";
import {
  createDraftsAndQueueSlice,
  type DraftsAndQueueSlice,
} from "./slices/drafts-and-queue-slice";
import {
  createSessionCreateSlice,
  type SessionCreateSlice,
} from "./slices/session-create-slice";
import {
  createSessionResolutionSlice,
  type SessionResolutionSlice,
} from "./slices/session-resolution-slice";
import {
  createSessionSeedSlice,
  type SessionSeedSlice,
} from "./slices/session-seed-slice";
import {
  createNavigationSlice,
  type NavigationSlice,
} from "./slices/navigation-slice";
import {
  createInboxViewFiltersSlice,
  type InboxViewFiltersSlice,
} from "./slices/inbox-view-filters-slice";
import {
  createPaletteAndFollowSlice,
  type PaletteAndFollowSlice,
} from "./slices/palette-and-follow-slice";
import {
  createTriggersAndModsSlice,
  TRIGGERS_AND_MODS_SYNC_OPTS,
  type TriggersAndModsSlice,
} from "./slices/triggers-and-mods-slice";
import {
  createReplicationSlice,
  type ReplicationSlice,
} from "./slices/replication-slice";
import {
  createSyncAcksSlice,
  type SyncAcksSlice,
} from "./slices/sync-acks-slice";
import {
  createGestureBridgeSlice,
  type GestureBridgeSlice,
} from "./slices/gesture-bridge-slice";
import {
  createSyncIntakeSlice,
  SYNC_INTAKE_SYNC_OPTS,
  type SyncIntakeSlice,
} from "./slices/sync-intake-slice";
import {
  createSyncCleanupSlice,
  type SyncCleanupSlice,
} from "./slices/sync-cleanup-slice";
import { newProjectKeyOf } from "./slices/session-create-slice";
import { dropRowFieldLocks } from "./slices/sync-cleanup-slice";
import { dropDraft } from "./slices/drafts-and-queue-slice";
import {
  snapshotInboxViewFromDraft,
  evictFocusOutsideOrderInDraft,
} from "./slices/inbox-view-filters-slice";
import {
  recordSessionView,
  recordCurrentConversationPointer,
} from "./slices/navigation-slice";
import type {
  CacheError,
  JournalError,
} from "./persistence/sqlite/storage-health";
import type { ScopeReplicaDisk } from "./scope-replica-hydrate";
import {
  removedRowsWindowId,
  writeRefusal,
  type RemovedRows,
  type RemovedRow,
  applyProbeAnswer,
} from "./removed-rows";
import type { ReplicationUpdate } from "@platform/engine";
import type { ActiveScopeRecords } from "./scope-replay-apply";
import { createScopeReplayActions } from "./scope-replay-actions";
import type { ScopeReplicaWrite } from "./scope-replica-runtime";
import type { ScopeCursor } from "./scope-commit";
import type { ScopeEntry } from "./scope-sync-state";
import {
  createRelayInboxSlice,
  relayGrantAction,
  type InboxRelayContact,
  type RelayInboxSlice,
} from "./relay-grant-action";
import {
  createRelayViewerPresenceSlice,
  type RelayViewerPresenceSlice,
  type RelayViewerSessionState,
} from "./relay-viewer-presence-slice";
import {
  createRelayTokenDeltasSlice,
  type RelayTokenDeltasSlice,
  type RelayTokenDeltasState,
} from "./relay-token-deltas-slice";
import * as deferredCache from "./deferred-cache-policy";
import { createSteerComposerSlice } from "./steer-composer-state";
import { resetDetailInvalidations } from "./doc-detail-cache";
import type { CloudPlacementProgress } from "@codecast/cloud-hosts/cloudPlacementProgress";
import type { RewindStagedMark } from "@codecast/daemon/rewindFiles";
import type { RoleIcon } from "@codecast/org/roleIcon";
import { crawlWatermarkScope } from "../hooks/syncMetaKeys";
import type { SharedObjectKind } from "@codecast/entities";

import { carryNodeSessions } from "../lib/workflowRun";
import {
  bindInboxBootLifecycle,
  bootInboxPersistence,
  hydrateConversation,
} from "./inbox-hydration";
import {
  dropCachedMessages,
  queueMessageCacheTrim,
  messageWarmState,
} from "./store-eviction";
export {
  isSessionDismissed,
  isSessionKilled,
  isSessionStashed,
} from "../lib/sessionRetirement";
import { create } from "zustand";
import { useSyncExternalStore, useRef } from "react";
import {
  mutativeMiddleware,
  action,
  isParkedDispatchError,
  sync,
  bindUndoStore,
  type DurableCreateContinuation,
} from "./mutativeMiddleware";
import { sameShape, withoutUndo } from "@platform/engine";
import { type PendingEntry } from "./syncProtocol";
import { installStoreListenerCensus } from "./storeListenerCensus";
import { installStoreWakeDiagnostics } from "./store-wake-diagnostics";
import {
  isWindowStoreActive,
  subscribeWindowStoreStart,
} from "../lib/windowRole";
import {
  REGISTRY_SYNC_OPTS,
  collectionInitialState,
  type RegisteredCollectionSlots,
} from "./clientSyncRegistry";
import { type UserRest } from "@codecast/inbox/inboxProjection";
import { type AgentStatus } from "@codecast/sessions/agentStatus";

// The declared overlays — the ONLY sanctioned local deviations from the shared
// projection (sync-convergence C5). Bounds live with the enumeration.
import {
  BLOCKED_REVIVE_TTL_MS,
  HIDDEN_OVERRIDE_SETTLE_MS,
  convHasPendingSend,
  pendingRowsUnsettled,
  isInterruptControlMessage,
} from "./inboxOverlays";
import { monotonicNow } from "./syncActivity";
export {
  BLOCKED_REVIVE_TTL_MS,
  HIDDEN_OVERRIDE_SETTLE_MS,
} from "./inboxOverlays";
export {
  DECLARED_INBOX_OVERLAYS,
  collectInboxOverlayDeps,
  isOverlayAffected,
  overlaysAffecting,
  anyOverlayActive,
  convHasPendingSend,
  isInterruptControlMessage,
  sessionsWithPendingSend,
  pendingSendIdsOf,
  freshReviveRequestIds,
  type DeclaredInboxOverlay,
  type InboxOverlayDeps,
} from "./inboxOverlays";
export { monotonicNow } from "./syncActivity";
import { type ChildPromptInfo } from "../lib/child-prompt";

import type { SessionActivity } from "@codecast/inbox/inboxProjection";
import type {
  MergeBackStatus,
  SubagentCaps,
  SubagentSlot,
} from "@codecast/agent-clients/subagentFleet";
import type { LocalMirror } from "@codecast/cloud-hosts/localMirror";
import type { OpenTaskReport } from "@codecast/sessions/openTasks";
import type { BrowserPaneOffer } from "@codecast/browser/browserPaneOffer";

export type { PendingEntry } from "./syncProtocol";

// Convex-id check lives in lib/entityLinks (the entity-routing source of truth).
// What the sidebar-hosted create modal is showing. One name, three spellings
// collapsed (the field, the opener's parameter, and the action).
export type CreateModalKind = "task" | "plan" | "doc" | "chat" | "huddle";

// A trigger strip request (see triggerStripRequest): taskId null means the
// conversation's all-triggers view; expand asks the strip to open.
/** The fields the triggers page's form edits (agentTasks.webUpdate's args). */
export type TriggerEdit = {
  prompt?: string;
  title?: string;
  mode?: string;
  agent_type?: string;
  project_path?: string;
  schedule_type?: "once" | "recurring" | "event";
  interval_ms?: number;
  run_at?: number;
  event_filter?: import("@codecast/triggers/triggerEvents").TriggerScopeFilter;
};
export type TriggerStripRequest = {
  convId: string;
  taskId: string | null;
  expand: boolean;
  nonce: number;
};

// Imported for internal use AND re-exported so the many call sites that import
// `isConvexId` from the store keep working.
import { isConvexId } from "../lib/entityLinks";
import { bridgeUserId, myUserId } from "./inbox/utils/viewer-id";

import { isHostedAgentType } from "@codecast/agent-clients/agentClients";

/** The stub key of the project a stub's first send starts (the composer's new
 *  project switch), read before or after createSession files the stub into
 *  it; null for every other send, including later ones from the rekeyed row,
 *  which still carries `_newProject`. */
export const newProjectHref = (clientKey: string): string =>
  `/projects/${clientKey}`;

export function newProjectStartedBy(sessionId: string): string | null {
  const row = useInboxStore.getState().sessions[sessionId];
  const key = newProjectKeyOf(sessionId);
  return row?.project_id === key || (row?._newProject && !row.project_id)
    ? key
    : null;
}
import { retryHostedStart } from "../lib/startHostedConversation";
export { isConvexId };

// Canonical entity-derivation helpers live in lib/liveEntities. Re-exported here
// so existing call sites that import from the store keep working.
export {
  resolveAssigneeInfo,
  resolveSessionAuthor,
  computePlanProgress,
  mergeLiveTasks,
} from "../lib/liveEntities";
import { setSessionTargetDevice } from "./session-reconfigure";
// Team chat lives in its own slice: four delta-synced collections plus the
// optimistic writers over them. Spread into the config below, and its state
// shape is folded into InboxStoreState so the draft type covers it.
import {
  createChatSlice,
  CHAT_SYNC_REGISTRY,
  selectChannelReadMarker,
  type ChatSliceState,
} from "./chatSlice";
import {
  bindOptimisticMessageWriter,
  createOrgSlice,
  ORG_SYNC_REGISTRY,
  type OrgSliceState,
} from "./orgSlice";
import { writeAsServerShape } from "./serverShape";

import {
  createInitiativeSlice,
  type InitiativeSliceActions,
} from "./initiativeSlice";
import {
  createProjectUpdatesSlice,
  type ProjectUpdatesSliceActions,
} from "./projectUpdatesSlice";
import {
  createLineWorkflowSlice,
  type LineWorkflowSliceActions,
} from "./lineWorkflowSlice";
import { createLineSlice, type LineSliceActions } from "./lineSlice";
import { createTrialSlice, type TrialSliceActions } from "./trialSlice";
import {
  createExpectationsSlice,
  type ExpectationsSliceActions,
} from "./expectationsSlice";
import { createOpsSlice, type OpsSliceActions } from "./opsSlice";
import {
  approvalCardActions,
  type ApprovalCardActions,
} from "./approval-card-actions";
import {
  createLiveArtifactsSlice,
  type LiveArtifactsSliceActions,
} from "./liveArtifactsSlice";
import {
  createMeetingBotsSlice,
  type MeetingBotsSliceActions,
} from "./meetingBotsSlice";
import {
  createAgentConnectionsSlice,
  type AgentConnectionsSliceActions,
} from "./agentConnectionsSlice";
import { createComposeSlice, type ComposeSliceState } from "./composeSlice";
import {
  CALLS_SYNC_OPTS,
  createCallsSlice,
  rejectDeleteCallRecording,
  type CallsSlice,
} from "./slices/calls-slice";
import {
  createWorkspaceSlice,
  readCriticalUiPrefs,
  type WorkspaceSlice,
} from "./slices/workspace-slice";
import {
  createTabsSlice,
  syncActiveInboxTabPath,
  type TabsSlice,
} from "./slices/tabs-slice";
import { createDevicesSlice, type DevicesSlice } from "./slices/devices-slice";
import {
  answerDecisionDraft,
  createDecisionsSlice,
  type DecisionsSlice,
  type DecisionsSliceDeps,
} from "./slices/decisions-slice";
import {
  createStacksAndGoalsSlice,
  type StacksAndGoalsSlice,
} from "./slices/stacks-and-goals-slice";
import {
  createDocsSlice,
  type DocsSlice,
  type MentionDocItem,
} from "./slices/docs-slice";
import {
  acknowledgeCreateProjectAttachDraft,
  seedCreatedRowDraft,
  createPlansProjectsSlice,
  rejectCreateProjectDraft,
  type MentionPlanItem,
  type PlanRef,
  type PlansProjectsSlice,
} from "./slices/plans-projects-slice";
import {
  createTasksSlice,
  TASKS_SYNC_OPTS,
  type MentionTaskItem,
  type TaskRef,
  type TasksSlice,
} from "./slices/tasks-slice";
import {
  COMMENTS_SYNC_OPTS,
  createCommentsSlice,
  rejectCommentMutationDraft,
  type CommentsSlice,
} from "./slices/comments-slice";
import {
  createTeamsSlice,
  TEAMS_SYNC_OPTS,
  type TeamsSlice,
} from "./slices/teams-slice";
import {
  createSettingsSlice,
  SETTINGS_SYNC_OPTS,
  type SettingsSlice,
} from "./slices/settings-slice";
import {
  appendOptimisticMessage,
  createMessagesSlice,
  type Message,
  type MessagesSlice,
} from "./slices/messages-slice";
import {
  CLIENT_STATE_SYNC_OPTS,
  createClientStateSlice,
  resolveInboxHome,
  resolveInboxViewMode,
  type ClientStateSlice,
  type ClientUI,
} from "./slices/client-state-slice";
// Re-exported so chat surfaces import their selectors from the store, like every
// other view does, instead of reaching into the slice file.
export {
  selectChatRail,
  selectChannelMessages,
  selectChannelReadMarker,
  selectThreadMuted,
  selectThreadReplies,
  selectChatReactions,
  teamChannelPushOpts,
  isChatRoomRefusal,
  chatSendState,
  chatReactionStubId,
  newChatMessageClientId,
  newChatChannelClientId,
  CHAT_CHANNEL_STUB_PREFIX,
  CHAT_MESSAGE_STUB_PREFIX,
  CHAT_READ_STUB_PREFIX,
  CHAT_REACTION_STUB_PREFIX,
} from "./chatSlice";
export type {
  ChatChannelRow,
  ChatMessageRow,
  ChatReadRow,
  ChatReactionRow,
  ChatSlackLinkRow,
  ChatRailRow,
  ChatRailChannel,
  ChatRailScope,
  ChatNotifyLevel,
  ChatSendOptions,
} from "./chatSlice";
export type {
  ThreadInboxRow,
  ThreadKind,
  ThreadLastReply,
} from "./threadTypes";
export { threadRowId } from "./threadTypes";
import type { ThreadsCursor } from "./threadTypes";
import { resetDetailPins, type PullRequestDetailRow } from "../lib/detail-rows";

import { rejectCreateStubInDraft } from "./create-stub-rejection";
import {
  createScopeSubscriptionSlice,
  type ScopeSubscriptionSlice,
} from "./scope-subscriptions";
export type { ThreadsCursor } from "./threadTypes";

// -- Types --

// The collections the cross-entity change feed can upsert/prune. Keep in sync
// with hooks/useSyncChangeFeed's ENTITY_COLLECTION map.
export { writeAsServerShape };

export type FeedCollection =
  | "sessions"
  | "tasks"
  | "docs"
  | "plans"
  | "projects";

export type PrStatus = {
  pr_id: string;
  repository: string;
  number: number;
  title?: string;
  state: string;
  at: number;
};

/** The role a session row belongs to, as the server snapshots it on the row. */
export type SessionRoleSnapshot = {
  _id: string;
  short_id: string;
  name: string;
  handle: string;
  avatar: string;
  status: string;
  tenure_kind: "standing" | "program";
  given_name?: string | null;
  icon?: RoleIcon | null;
};

export type CloudContextTooLarge = {
  total_bytes: number;
  cap_bytes: number;
  files: Array<{ path: string; bytes: number }>;
};
export type InboxSession = {
  _id: string;
  session_id: string;
  title?: string;
  short_title?: string | null;
  subtitle?: string;
  updated_at: number;
  // conversations.status ("active" | "completed") — a working-set membership
  // input (shared inWorkingSet). Absent on rows cached before it shipped; the
  // membership adapter reads absence as "active" (the schema admits no other
  // value a cached row could hide).
  status?: string;
  // Overlay-borne fact (INBOX_FACT_FIELDS): whether the newest turn permits a
  // park verdict — the server computed it from the newest message, including
  // the probed fallback the row's preview lacks.
  last_turn_allows_park?: boolean | null;
  started_at?: number;
  project_path?: string;
  git_root?: string;
  git_branch?: string;
  git_remote_url?: string;
  agent_type: string;
  // Local-only create intent for ContextChat stubs. Persisted with the stub so
  // an outbox-cap/boot heal can reissue createSession without losing the
  // originating task/doc/plan relation; the server row never needs this field.
  _linkedObject?: { type: string; id: string };
  // Local only: a stub started from its project's own composer, so the create
  // makes it the project's canonical session (session-projects.md SP4).
  _projectDefault?: boolean;
  // Local only: the new-session composer's Project toggle. The create makes a
  // project named after the first message, with this session as its
  // canonical one (session-projects.md SP4).
  _newProject?: boolean;
  // Local-only recovery metadata for a cross-agent continuation. The server
  // represents it as parent_conversation_id (not forked_from), but a stranded
  // stub must still reissue forkFromMessage with target_agent_type rather than
  // degrade into a blank createSession.
  _forkTargetAgentType?: string;
  // Local-only launch intent captured when createSession is enqueued. If the
  // create parks and the user changes a picker on the stub before it lands,
  // rekey reconciliation compares the latest row with this frozen snapshot and
  // durably reconfigures the blank real session before sending its first turn.
  _launchSnapshot?: SessionLaunchSnapshot;
  // Local-only filing intent for a session created while a label filter was
  // focused. It survives a parked create/reload and is cleared only after the
  // authoritative bucket-assignment row syncs back.
  _postCreateBucketId?: string;
  // Local-only "kept draft" marker for a deferred compose stub the user chose
  // to keep instead of abandoning. It is what makes a 0-message blank VISIBLE
  // in the inbox (placeInboxRows' engaged-blank gate) and immune to the
  // orphaned-stub ghost sweep until the draft is sent or the row dismissed.
  _hasDraft?: boolean;
  // Local-only marker on the deferred blank a fresh launch lands on. Until
  // its first send it is the home screen's composer, not a session: it wears
  // no "Starting…" state and takes no inbox row (isIdleLandingStub).
  _landing?: boolean;
  // Last-known model id (e.g. "claude-opus-4-8"); conversations can switch
  // models mid-stream. Shown as an inbox badge when ui.show_model_badge is on.
  model?: string | null;
  effort?: string | null;
  // Per-session stable-context launch override and feed exclusions. These are
  // local-only while a new-session stub is pending, then ride create/reconfigure.
  stable_mode?: string;
  /** Blank session: the agent definition it launches as (compose "as" pill). */
  agent_definition?: string;
  stable_exclude?: string[];
  message_count: number;
  idle_summary?: string;
  // The agent's pinned "where this thread stands" line (`cast state`), with the
  // clock and message_count from when it was written. The card renders its
  // headline in place of idle_summary and dims it as the gap grows — see
  // packages/sessions/src/threadState.
  thread_state?: string | null;
  thread_state_at?: number | null;
  thread_state_msg_count?: number | null;
  // Declared tri-state of that line: "working" | "blocked" | "done". Changes
  // only on a state write, so thread_state_at in the wake signature covers it.
  thread_state_status?: string | null;
  is_idle: boolean;
  // True when an AskUserQuestion poll is open and unanswered. The agent is
  // blocked on the user, so this always means "needs input" regardless of the
  // raced agent_status. Derived server-side from message data.
  awaiting_input?: boolean;
  is_unresponsive?: boolean;
  is_connected?: boolean;
  has_pending: boolean;
  // The daemon's own status, before any trust rule. Never read it as what the
  // agent is doing: derive that at read time (agentStatusAt, deriveLiveAt),
  // since a verdict moves with time while this fact does not (ct-56054).
  agent_status?: AgentStatus;
  // The is_idle inputs (ct-47609), overlay-owned facts: the replica re-derives
  // is_idle / is_unresponsive / the trusted status at its own clock from these
  // (shared deriveLiveAt), so the idle grace, a heartbeat lapse and the status
  // decay flip locally without a server re-execution.
  agent_status_updated_at?: number | null;
  // The settle's own facts (ct-49533): agent_status_boundary says the status
  // settled the row on a resume / clear / manual compact rather than on a turn
  // ending — a placement input, and the signal any completion-reactive surface
  // (a chime, unread) must ignore. turn_completed_at is when the lead turn
  // ended, the per-turn identity for a session the harness keeps alive for
  // background work, whose status then stops moving between turns.
  agent_status_boundary?: boolean | null;
  // When the lead turn behind the current status ended (ct-49533). The stamp
  // outlives later status writes, so it names the delivery even for a session
  // the harness keeps alive afterwards — which is what the done and working
  // classes sort a bucket by (ct-49550).
  turn_completed_at?: number | null;
  hibernated_at?: number | null;
  last_heartbeat?: number | null;
  liveness_lease_end?: number | null;
  last_role_is_user?: boolean | null;
  auq_open?: boolean | null;
  daemon_alive_until?: number | null;
  producing_until?: number | null;
  // A child of this row is asking (overlay fact, ct-56051): lifts the parent
  // into QUESTIONS when the asking child is not held here.
  child_asking?: boolean | null;
  child_asking_until?: number | null;
  child_prompt?: ChildPromptInfo | null;
  tmux_session?: string | null;
  /** "sdk" while the live session runs in an Agent SDK host (overlay fact); null on tmux. */
  claude_backend?: "sdk" | null;
  permission_mode?: string | null;
  // When the agent process behind this session started. Background watches and
  // monitors armed before it belong to a process that has been replaced, so
  // they are dead however alive the session is (see monitorRows).
  agent_started_at?: number | null;
  // The daemon's verified open background work (packages/sessions/src/openTasks) and
  // when it last checked. Overlay-borne. Lets the inbox draw a "↳ Background …"
  // row without this conversation's messages, and tells the message-derived
  // rows which watches the daemon found dead.
  open_tasks?: OpenTaskReport[] | null;
  open_tasks_at?: number | null;
  // What the agent is doing right now ("editing chat.ts"), overlay borne
  // (conversations.activity). Read it through isSessionActivityFresh: a card
  // shows it only while the row is working and the stamp is fresh, and
  // subscribes to its text and stamp, never the object (each overlay push
  // hands back a new object).
  activity?: SessionActivity | null;
  is_deferred?: boolean;
  // When the user deferred the row; orders deferred rows by defer time.
  inbox_deferred_at?: number | null;
  // The user's own rest verdict — where they filed the row (Needs You, Done,
  // Dormant) — current per the server's inbox_rest_at >= updated_at rule, the
  // same contract as is_deferred. The raw stamp rides along so the optimistic
  // write sets both and the client re-checks currency as updated_at moves.
  user_rest?: UserRest | null;
  inbox_rest?: UserRest | null;
  inbox_rest_at?: number | null;
  // The settle classifier's verdict for the CURRENT settle (server nulls a
  // stale one), consulted only when the agent made no declaration of its own.
  settle_verdict?: "done" | "needs_input" | "dormant" | null;
  is_pinned?: boolean;
  // When the user pinned this session (Date.now() ms). Drives a stable order in
  // the Pinned group so cards don't reshuffle on agent status churn.
  inbox_pinned_at?: number | null;
  // The person talked to this nested session (a flow station), so it stands
  // alone in their inbox (shared isAdoptedChild). Set by adoptSession.
  inbox_adopted_at?: number | null;
  // An adopted flow station's flow: its name and run (enrichInboxSessionRow).
  flow_name?: string | null;
  flow_run_id?: string | null;
  inbox_dismissed_at?: number | null;
  // Stash = set aside WITHOUT killing. Hides the session from the active
  // buckets into the Stashed group (above Dismissed) while the agent keeps
  // running. Same absolute-flag semantics as dismiss; a dismiss clears it.
  inbox_stashed_at?: number | null;
  inbox_snoozed_until?: number | null;
  // "Stash and hide": the stash survives trigger wakes (a plain stash pops
  // back on one). Honored only while inbox_stashed_at is set — see the shared
  // isStashHidden. Every stash write sets it, true or null.
  inbox_stash_hidden?: boolean | null;
  // The RETIRED marker — the user tore this session down. Set by every kill
  // surface (`cast kill`, the web killSession command, applyHideTransition's
  // kill branch) and outranks every other state signal: a killed row is never
  // "working" and never "waiting for input", however stale its has_pending /
  // agent_status still are. Cleared only by a sanctioned revival (an explicit
  // send, Restart, undismiss) — see classifyWorkState in convex/inboxFilters.ts,
  // whose precedence the client predicates below mirror.
  inbox_killed_at?: number | null;
  // A Close (shared isClosedSession): equal to inbox_dismissed_at while closed.
  inbox_closed_at?: number | null;
  last_user_message?: string | null;
  // Newest image in the conversation (server-denormalized, see convex schema).
  // Presence doubles as "this session has images"; rendered as the inbox row
  // thumbnail when the inbox_image_thumbs pref is on.
  image_preview_url?: string | null;
  // Teammate comment threads (message/code/global anchors) still unresolved —
  // the card's "someone flagged this" chip. Server-derived on the inbox row.
  open_comment_threads?: number;
  // Who spoke last in those open threads and what they said (denormalized by
  // comments.refreshCommentSignal). author_id is a users id string or "agent";
  // the chip mutes itself when the viewer spoke last.
  last_comment_author?: string | null;
  last_comment_author_id?: string | null;
  last_comment_excerpt?: string | null;
  last_comment_at?: number | null;
  session_error?: string;
  // True when the session's latest turn is an unresolved Claude Code auth/API
  // error banner ("Please run /login · API Error: 401 …") — the CLI was signed
  // out / rate-limited mid-turn and is parked waiting on the user to
  // re-authenticate or retry. Surfaced by the server; routes the row to
  // needs-input and shows a distinct "login" badge. Self-clears when a real
  // turn supersedes the banner.
  pending_api_error?: boolean;
  // "auth" | "limit" | "throttle" | "error" | "connection" | "fatal" — which
  // banner family parked the session; picks the badge label ("login" /
  // "limit" / "throttled" / "dropped" / "failed"; self-retrying "error" gets
  // none).
  pending_api_error_kind?: string | null;
  // When the block landed (the newest banner message's timestamp) — renders
  // the ticking "Xm ago" on the blocked-sessions banner and its rows.
  pending_api_error_at?: number | null;
  /** A hosted conversation whose last turn ended on a stop notice: the
   *  notice's kind (conversations.hosted_stop). lib/hostedNotice hostedStopOf. */
  hosted_stop?: string | null;
  context_tokens?: number | null;
  last_model_call_at?: number | null;
  implementation_session?: { _id: string; title?: string };
  is_subagent?: boolean;
  parent_conversation_id?: string;
  // Visible-child pointer: the session that spawned this one (agent-team
  // teammate → its lead). Unlike parent_conversation_id it does NOT mark the
  // row a subagent — the card stays top-level; it only powers the parent
  // click-through. agent_team_name/agent_name identify the teammate so a
  // name in a transcript can resolve to the sibling session carrying it.
  spawned_by_conversation_id?: string | null;
  // The project a person put this session in; workers derive theirs
  // (store/workProjects, packages/sessions/src/sessionProject).
  project_id?: string | null;
  // The handoff pair (`cast handoff --to`, handoff.start): where a child came
  // from and where a source continued. Links only; neither marks the row a
  // subagent.
  handed_off_from_conversation_id?: string | null;
  handed_off_to_conversation_id?: string | null;
  handed_off_from_details?: {
    conversation_id: string;
    short_id: string;
    title?: string | null;
    agent_type?: string | null;
    model?: string | null;
  } | null;
  handed_off_to_details?: {
    conversation_id: string;
    short_id: string;
    title?: string | null;
    agent_type?: string | null;
    model?: string | null;
  } | null;
  agent_team_name?: string | null;
  agent_name?: string | null;
  active_plan?: PlanRef;
  active_task?: TaskRef;
  worktree_name?: string | null;
  worktree_branch?: string | null;
  // "Run in the cloud", before the host has it: the row is parked on the cloud
  // device while a local daemon prepares the host and acquires its worktree
  // there (cloud_spawn). Cleared by cloud.placeConversation, so its absence is
  // the honest "this session is placed and running".
  cloud_placement?: "pending" | null;
  // Where a cloud session runs on the host: its own worktree (absent/null =
  // isolated) or the host's main checkout ("shared"). Stamped at create and by
  // placement; the card's chip and the header badge read it.
  cloud_workspace?: "isolated" | "shared" | null;
  // What a cloud worktree started from (stamped once, at placement): the
  // laptop branch/commit it was seeded with, whether that tree was dirty, or
  // origin/main with the reason for an automatic downgrade. The chip shows
  // `@<base7>`, the header tooltip the "Started from …" line.
  cloud_seed?: {
    source: "checkout" | "origin_main";
    base: string;
    branch?: string | null;
    dirty?: boolean | null;
    laptop_root?: string | null;
    device_id?: string | null;
    reason?: string | null;
    at: number;
  } | null;
  // The last cloud placement failed because the project context was over the
  // cap: the files that would have to stay behind (home-relative, largest
  // first). The error banner asks whether to leave them out.
  cloud_context_too_large?: CloudContextTooLarge | null;
  cloud_placement_progress?: CloudPlacementProgress | null;
  // A cloud session's tree mirrored live into a worktree on one of the
  // owner's laptops: the laptop running it writes this (starting, live,
  // paused, local_edit, error); the header chip and the machine menu read it.
  local_mirror?: LocalMirror | null;
  // A bulk migration (Settings → Migration) is moving this session between
  // machines: the row is fenced (messages queue) until the destination owns
  // it. The batch id links the card to its progress row.
  migration_batch_id?: string | null;
  workflow_run_id?: string | null;
  // A dynamic-workflow agent conversation (server-emitted beside
  // workflow_run_id, always a boolean — `|| false`). Read by isSub via
  // isAgentSpawnedConversation so the chime stands down on it exactly as the
  // needs-input push does.
  is_workflow_sub?: boolean;
  is_workflow_primary?: boolean;
  workflow_run_status?: string | null;
  // "workflow": a Workflow-tool run, inside this session's own agent process (a
  // codecast flow run has station sessions of its own and reports back).
  workflow_run_kind?: string | null;
  workflow_run_name?: string | null;
  workflow_run_agents_done?: number | null;
  workflow_run_agents_total?: number | null;
  workflow_run_activity?: string | null;
  workflow_run_started_at?: number | null;
  // The schedule (agent_tasks row) that spawned this conversation as a run.
  // Lets the sidebar badge/strip attribute any historical run to its schedule.
  agent_task_id?: string | null;
  // Denormalized armed inject-trigger state ("none" | "standing" | "once") —
  // the shared classifier's structural-dormancy input (placeProjectableRow),
  // read off the row instead of agent_tasks. Absent reads as "none".
  armed_trigger_kind?: string | null;
  // The pull request this session shepherds, folded onto the row by the server
  // so a card can show its state without reading pull_requests. `state` is the
  // shepherd state (review_pending, ci_red, behind, approved, merged, ...).
  pr_status?: PrStatus | null;
  // The subagent fleet (convex/subagentFleet.ts): a worker's slot ("running"
  // or "queued"), when it took it, the machine and limits it counts against,
  // and what became of its worktree's changes when it ended.
  subagent_slot?: SubagentSlot | null;
  subagent_slot_at?: number | null;
  subagent_slot_device?: string | null;
  subagent_caps?: SubagentCaps | null;
  merge_back?: MergeBackStatus | null;
  // The page an agent offered as a pane (`cast browser pane <url>`). The card
  // wears a small glyph while the offer is unhandled; opening or dismissing it
  // stamps opened_at. See lib/browserPaneOffer.
  browser_pane_offer?: BrowserPaneOffer | null;
  // Harness /loop state (server-folded from ScheduleWakeup / wakeup-fire
  // messages; see convex/loopState.ts). An armed loop rows this session into
  // the inbox trigger set like an armed trigger. Never "stopped" here — the
  // server projects tombstones as null.
  loop_state?: {
    status: "armed" | "waking";
    wakeup_at: number;
    armed_at: number;
    fired_at?: number;
    event_at: number;
    reason?: string;
    prompt?: string;
  } | null;
  forked_from?: string | null;
  parent_message_uuid?: string | null;
  // Messages inherited from the parent up to the fork point. Lets the branch
  // map show this branch's own size (message_count - fork_copied) when the row
  // is sourced from the session cache rather than the fork-details payload.
  fork_copied?: number;
  icon?: string;
  icon_color?: string;
  // The session's character (docs/architecture/session-characters.md S1): the
  // chosen face key and name, absent for the hash default. Read only through
  // lib/sessionIdentity.
  character_avatar?: string | null;
  character_name?: string | null;
  // A plain session's drawn icon (roleIcons.requestSessionIcon), worn by its header pin with characters off.
  drawn_icon?: RoleIcon | null;
  // Org pointers and, when one is set, a snapshot of that role so the row can
  // wear the role's face and name without the org tree loaded.
  org_role_id?: string | null;
  standing_role_id?: string | null;
  role?: SessionRoleSnapshot | null;
  // Kept-for-later flag. Drives the Favorites top-level view (a long-term set,
  // grouped by project) — the same session cache, filtered. Set optimistically
  // by toggleFavorite and carried on both the inbox and favorites server rows.
  is_favorite?: boolean;
  dismissed_at?: number;
  team_id?: string | null;
  is_private?: boolean;
  // The per-session team level. The inbox projection never carries it; the
  // field holds only what setTeamVisibility wrote optimistically, so a reader
  // prefers a server row's value when it has one (lib/teamFeedRows).
  team_visibility?: string | null;
  // Which device currently runs this session (null = unassigned; auto-routing
  // picks the most-recently-active local machine on next send).
  owner_device_id?: string | null;
  // The saved Claude account the session is pinned to (null = the machine's login).
  cc_account?: string | null;
  // The Codex account the process is signed in as. Absent on rows written
  // before the field was projected; null means the session never recorded one.
  codex_account?: string | null;
  // LOCAL-ONLY, blank sessions only: the machine the user picked in the
  // new-session row. A request, not a fact — it rides the create (see
  // createSessionFromStub) and routing may still fall back, after which
  // owner_device_id is the truth. Never written to the server as a field.
  target_device_id?: string | null;
  // The session's author (conversation.user_id). The inbox is user-scoped, so a
  // synced row is always the current user's own — but a teammate's session can be
  // INJECTED into this same cache (deep-link / search / command-palette open). The
  // card shows the author only when this isn't the current user. author_name/avatar
  // are the source-provided display fallback for injected rows whose author isn't on
  // the live team roster; otherwise the name/avatar derive from the roster by user_id.
  user_id?: string;
  author_name?: string | null;
  author_avatar?: string | null;
  // Second-party owner (the member routed to steer a session run by another
  // account) and the caller-relative "this session is mine to triage" verdict,
  // both stamped by the server (computeInboxSessions). Team mode reads these to
  // keep a foreign teammate row READ-ONLY — dismiss/stash/pin/kill mutate global
  // conversation fields, so acting on a teammate's card would hide it from them.
  owner_user_id?: string | null;
  owned_by_me?: boolean;
  // Unacknowledged handoff: a teammate assigned this session to the current user
  // and they haven't acked it yet (session_owners.seen_at unset). Stamped by
  // computeInboxSessions; cleared by ackSessionAssignment (server) and
  // clearAssignedPing (local-first).
  assigned_ping?: { by_name: string; note?: string | null; at: number } | null;
  // An Anchor's session renders under its bot identity (acting_user_id), shown
  // even on the host's own row; is_anchor marks it a standing member.
  acting_user_id?: string | null;
  is_anchor?: boolean;
  persistent?: boolean;
  anchor_id?: string | null;
};

export type ConversationMeta = Record<string, any>;

export type ForkChild = {
  _id: string;
  user_id?: string;
  title: string;
  short_id?: string;
  started_at?: number;
  username?: string;
  parent_message_uuid?: string;
  message_count?: number;
  agent_type?: string;
  session_id?: string;
  // Enriches the BranchSelector chip + hover; all free off the conversation row
  // (see mapForkDetails). fork_copied = messages inherited from the parent up to
  // the fork point, so message_count - fork_copied is this branch's own size.
  updated_at?: number;
  last_message_preview?: string;
  last_message_role?: string;
  last_user_message_at?: number;
  status?: string;
  git_branch?: string;
  fork_copied?: number;
  fork_status?: "copying" | "complete" | "failed";
  // First user prompt past the fork point — the divergent message that
  // distinguishes this branch from its siblings (see mapForkDetails).
  first_divergent_preview?: string;
  // The conversation this branch was forked from — the origin line whose
  // post-fork size the branch selector shows as "main". Stamped by the client
  // when the fork family is assembled (children: this conversation, siblings:
  // its parent); never persisted.
  origin_id?: string;
  // Client-seeded stub that stands in until the server row lands. It knows its
  // inherited history only as far as the client had it loaded, so it never
  // contributes to origin-line arithmetic.
  optimistic?: boolean;
  // Triage/visibility state off the same conversation row. preloadForkSessions
  // copies these onto the seeded row so a stashed/dismissed/killed branch never
  // masquerades as an active needs-input card at boot.
  forked_from?: string | null;
  project_path?: string;
  git_root?: string;
  inbox_dismissed_at?: number | null;
  inbox_stashed_at?: number | null;
  inbox_snoozed_until?: number | null;
  inbox_stash_hidden?: boolean | null;
  inbox_killed_at?: number | null;
  inbox_pinned_at?: number | null;
  inbox_adopted_at?: number | null;
};

// The loose conversation-summary shape every cache-seeding surface maps its
// server payload into: fork preloads (ForkChild), the ?s= deep-link inject
// (getConversation), the palette inject (performListRecentSessions rows and
// favorite store rows), and task/doc/workflow linked-session opens
// (taskMining snapshots). All of them seed `store.sessions` from data narrower
// than a synced row, so they share ONE constructor below instead of each
// hand-picking fields — hand-picked shapes are how stashed sessions seeded as
// active cards and flashed into the inbox at boot (ct-42666).
export type SessionSummary = {
  short_id?: string;
  /** A staged "Rewind to here" in the session's checkout (conversations.rewind_staged). */
  rewind_staged?: RewindStagedMark | null;
  _id: string;
  session_id?: string;
  title?: string;
  updated_at?: number;
  started_at?: number;
  agent_type?: string | null;
  message_count?: number;
  is_idle?: boolean;
  project_path?: string | null;
  git_root?: string | null;
  forked_from?: string | null;
  parent_message_uuid?: string | null;
  parent_conversation_id?: string | null;
  user_id?: string;
  author_name?: string | null;
  author_avatar?: string | null;
  /** Set on a standing session (an anchor's or a role's): placement files it
   *  hidden, so a seeded copy must keep it or it shows as an active card. The
   *  raw conversation (getConversation) carries anchor_id, the inbox
   *  payloads is_anchor. */
  is_anchor?: boolean;
  anchor_id?: string | null;
  standing_role_id?: string | null;
  org_role_id?: string | null;
  inbox_dismissed_at?: number | null;
  inbox_stashed_at?: number | null;
  inbox_snoozed_until?: number | null;
  inbox_stash_hidden?: boolean | null;
  inbox_killed_at?: number | null;
  inbox_pinned_at?: number | null;
  inbox_adopted_at?: number | null;
};

export type CurrentConversationContext = {
  conversationId?: string;
  projectPath?: string;
  gitRoot?: string;
  agentType?: string;
  source?: "inbox" | "sessions";
};

/** Every kind with an "anyone with the link" switch besides conversations. */
export type PublicShareKind = Exclude<SharedObjectKind, "message">;

export type {
  TaskViewPrefs,
  DocViewPrefs,
  PlanViewPrefs,
  SavedView,
  SavedViewRow,
  InboxViewMode,
  ClientLayouts,
  ClientDismissed,
  ClientTips,
} from "./clientPrefsTypes";
import type { SavedViewRow, InboxViewMode } from "./clientPrefsTypes";

type Draft = InboxStoreState;

export { convBucketMap } from "./inbox/state/bucket-lookup";
export type { BucketItem } from "./slices/buckets-and-reads-slice";
export { viewerCommandsSession } from "./inbox/utils/session-classify";
export {
  ORG_LENS_MODES,
  groupSessionsForOrgLens,
  isOrgLensMode,
  orgLensAvailable,
  orgLensSourcesOf,
  orgLensWakeSig,
  sessionProjectId,
  type OrgLensGroup,
  type OrgLensMode,
  type OrgLensSources,
} from "./orgLens";
import {
  BUCKETS_AND_READS_SYNC_OPTS,
  createBucketsAndReadsSlice,
  rejectCreateBucketInDraft,
  acknowledgeCreateBucketAssignDraft,
  rejectUpdateBucketDraft,
  rejectAssignSessionToBucketDraft,
  type BucketAssignmentItem,
  type BucketsAndReadsSlice,
} from "./slices/buckets-and-reads-slice";
import { sessionStructuralSig } from "./inbox/state/wake-signatures";
import { type ScheduleNavSets } from "./inbox/view/inbox-visual-order";
import {
  type KilledShelf,
  EMPTY_KILLED_SHELF,
} from "./inbox/view/placement-model";

// How long after the last Ctrl+J/K before the "recent" view's live updated_at
// sort resumes (recentFreezeOrder clears). Long enough to span a burst of j/k,
// short enough that the list feels live again the moment you stop.
const RECENT_FREEZE_THAW_MS = 1800;
let recentThawTimer: ReturnType<typeof setTimeout> | null = null;

// The fresh-launch landing blank before its first send: still a local stub
// with no create in flight. Once the send materializes it, it is an ordinary
// new session again.
export function isIdleLandingStub(
  state: {
    sessions: Record<string, InboxSession>;
    pendingSessionCreates: Record<string, unknown>;
  },
  id: string | null | undefined,
): boolean {
  if (!id || isConvexId(id) || state.pendingSessionCreates[id]) return false;
  return !!state.sessions[id]?._landing;
}

// -- Store interface --

type SteerComposerStore = ReturnType<typeof createSteerComposerSlice>;

export interface InboxStoreState
  extends
    SessionTriageSlice,
    SessionMarksSlice,
    ConversationEditsSlice,
    MessageSendSlice,
    SessionCommandsSlice,
    DraftsAndQueueSlice,
    SessionCreateSlice,
    SessionResolutionSlice,
    SessionSeedSlice,
    NavigationSlice,
    InboxViewFiltersSlice,
    PaletteAndFollowSlice,
    TriggersAndModsSlice,
    ReplicationSlice,
    SyncAcksSlice,
    GestureBridgeSlice,
    SyncIntakeSlice,
    SyncCleanupSlice,
    ChatSliceState,
    OrgSliceState,
    InitiativeSliceActions,
    ProjectUpdatesSliceActions,
    LineWorkflowSliceActions,
    LineSliceActions,
    DevicesSlice,
    TrialSliceActions,
    ExpectationsSliceActions,
    OpsSliceActions,
    ApprovalCardActions,
    ScopeSubscriptionSlice,
    SteerComposerStore,
    RelayInboxSlice,
    RelayViewerPresenceSlice,
    RelayTokenDeltasSlice,
    LiveArtifactsSliceActions,
    MeetingBotsSliceActions,
    AgentConnectionsSliceActions,
    ComposeSliceState,
    CallsSlice,
    BucketsAndReadsSlice,
    WorkspaceSlice,
    TabsSlice,
    DecisionsSlice,
    StacksAndGoalsSlice,
    TasksSlice,
    DocsSlice,
    PlansProjectsSlice,
    CommentsSlice,
    TeamsSlice,
    MessagesSlice,
    SettingsSlice,
    ClientStateSlice,
    Omit<
      RegisteredCollectionSlots,
      keyof (ChatSliceState &
        OrgSliceState &
        SteerComposerStore &
        CallsSlice &
        BucketsAndReadsSlice &
        DecisionsSlice &
        StacksAndGoalsSlice &
        TasksSlice &
        DocsSlice &
        PlansProjectsSlice &
        CommentsSlice &
        TeamsSlice &
        MessagesSlice &
        SettingsSlice &
        ClientStateSlice)
    > {
  sessions: Record<string, InboxSession>;
  pending: Record<string, PendingEntry>;
  currentSessionId: string | null;
  // This client's OWN last-focused conversation — persisted locally (IDB meta),
  // never synced. The boot-restore source of truth; see
  // recordCurrentConversationPointer for why it exists alongside the per-user
  // synced pointer.
  lastFocusedConversationId: string | null;
  collapsedSections: Record<string, boolean>;
  // "recent" view only: a frozen snapshot of the row order, set while the user is
  // navigating with Ctrl+J/K and cleared after a short idle. Recent sorts by
  // updated_at, which working sessions bump every heartbeat — without this the
  // list re-sorts under the cursor and j/k steps through a moving target. null =
  // live (re-sorts freely). Ephemeral: never persisted or synced.
  recentFreezeOrder: string[] | null;
  // Schedule projection for keyboard nav (standing sessions + runs collapsed
  // under a schedule group row, and the trigger view's group order), published
  // by GlobalSessionPanel from its agentTasks.webList subscription. Ephemeral:
  // never persisted or synced.
  scheduleNavSets: ScheduleNavSets | null;
  // The groupings the inbox panel offers as tabs, published by
  // GlobalSessionPanel so Ctrl+, cycles exactly the tabs on screen. Null
  // while no panel shows them. Ephemeral: never persisted or synced.
  inboxViewModesShown: readonly InboxViewMode[] | null;
  // One-shot request aimed at the trigger strip above a conversation. A
  // trigger row click (dock row, bar under a card) names its trigger and asks
  // for it expanded, so navigating FROM a trigger lands on that trigger's
  // detail even when the conversation carries several; a card click names no
  // trigger and returns the strip to its all-triggers view. Nonce-keyed: the
  // strip consumes each nonce at most once, so a stale request is inert.
  // Ephemeral.
  triggerStripRequest: TriggerStripRequest | null;
  // One-shot composer seed from a `?prefill=` deep link, published by the
  // /conversation/<id> page before it redirects to the inbox. It cannot ride the
  // URL: that redirect drops the query, and the inbox canonicalizes the address
  // again once the session resolves. Keyed by conversation so only that
  // session's composer takes it, and consumed there at most once. Ephemeral.
  composerPrefill: { convId: string; text: string } | null;
  viewingDismissedId: string | null;
  // The conversation the active inbox pane holds on screen in place of
  // currentSessionId: a link target not yet in `sessions` (loading, or a
  // teammate's share) or one the server refused. Published by that pane
  // (QueuePageClient) so per-session chords act on what is shown, never on the
  // session hidden behind it. Ephemeral.
  heldViewId: string | null;
  pendingNavigateId: string | null;
  renamingSessionId: string | null;
  pendingScrollToMessageId: string | null;
  // The bookmarked message's known timestamp, carried alongside the scroll
  // target so the conversation view can open the window AROUND it on first
  // paint (the prefetched getMessagesAroundTimestamp is centered on this same
  // value) instead of loading the live tail first and jumping afterward.
  pendingScrollToMessageTimestamp: number | null;
  pendingHighlightQuery: string | null;
  // Ids the LIVE listInboxSessions subscription (show_all:false) currently
  // returns. NOT a counting gate anymore (sync-convergence C4 deleted that
  // role — membership is computeInboxMembership over the replica's rows).
  // Leaving this set is when this client asks byIds whether a
  // foreign row it owns was disowned (settleDisownClaims).
  liveInboxIds: Set<string>;
  relayInboxCards: Record<string, number>;
  relayInboxContacts: Record<string, InboxRelayContact | undefined>;
  relayViewerPresence: Record<string, RelayViewerSessionState | undefined>;
  relayTokenDeltas: RelayTokenDeltasState;
  mintRelayGrant: ReturnType<typeof relayGrantAction>;
  // Team-mode active set: the ids the team board is currently showing (own +
  // teammates' team-visible), fed by the listTeamInboxSessions subscription.
  // The analogue of liveInboxIds for inbox_scope "team" — the panel gates the
  // visible set on this instead of liveInboxIds while team mode is on. Empty in
  // "mine" mode. Rows themselves live in the shared (never-prune) sessions cache;
  // this is only the membership set for the current team view.
  teamInboxIds: Set<string>;
  // Persisted twin of liveInboxIds (plain array: the native store JSON-serializes
  // meta blobs and generic hydration merges don't understand Sets). Written only
  // by setLiveInboxIds, hydrated manually at boot into liveInboxIds — so the FIRST
  // painted frame already renders the last-known authoritative set instead of
  // flashing the whole never-prune cache until the live payload lands.
  liveInboxIdList: string[];
  // Persisted twin of teamInboxIds, keyed by the team it belongs to. Seeded at
  // boot (seedTeamInboxIdsFromCache) ONLY when the client is in team scope and
  // the active team matches — so the first painted team-board frame shows the
  // last-known membership instead of falling back to the "mine" filter for a
  // second until the team subscription answers.
  teamInboxIdSnapshot: { team_id: string | null; ids: string[] } | null;
  // MRU "entered at" per session — bumped only when you switch INTO a session.
  // Drives the Tab switcher order + message eviction. Kept separate from
  // _seenUpToAt so the current session is always strictly the most recent (no
  // ties with the session you just left). Persisted so it survives a refresh.
  _lastViewedAt: Record<string, number>;
  // "Seen up to" per session — advanced only when you LEAVE a session. The
  // Slack-style "New" divider sits above the first message newer than this.
  // Because it only moves on leave, it stays constant for the whole visit, so
  // the line holds its position while you read. Persisted so reopening the app
  // still shows what arrived while you were gone.
  _seenUpToAt: Record<string, number>;
  // "Seen message_count" per session — the conversation's message_count at the
  // moment you LEFT it (same leave-time semantics as _seenUpToAt). Powers the
  // unread badge on branch chips, where the fork's own messages aren't loaded:
  // unread = message_count - max(seenCount, fork_copied). Absent (never opened)
  // falls back to fork_copied, so the whole post-fork branch reads as unread.
  _seenMessageCount: Record<string, number>;

  conversations: Record<string, ConversationMeta>;

  drafts: Record<string, Record<string, any>>;

  // Queued messages (Ctrl+Enter while the agent is busy): the texts waiting to
  // be auto-sent when the agent next reaches "needs input". Persisted exactly
  // like drafts (registered in CLIENT_SYNC_REGISTRY) so they survive navigation
  // and reload — a user message must never be lost. Keyed by conversation id.
  queuedMessages: Record<string, string[]>;

  // ── Threads page: per-card open state (ephemeral UI, raw set — the same
  // class as the palette toggle). Keyed by card id; the resolution rules
  // (default-open on unread, a user collapse holding until newer unread)
  // live in lib/threadCards. ──
  threadsCursor: ThreadsCursor;
  setThreadsCursor: (cursor: ThreadsCursor) => void;
  // -- Dispatch (provided by middleware) --
  _isDispatchWired: () => boolean;
  _setDispatch: (
    fn:
      | ((
          action: string,
          args: any,
          patches?: any,
          result?: any,
        ) => Promise<any>)
      | null,
    options?: { owner?: object },
  ) => void;
  _clearDispatch: (owner: object) => void;
  _setDispatchError: (
    fn: (action: string, error: unknown, args?: unknown) => void,
  ) => void;
  _setStorageHealth: (
    fn: ((healthy: boolean, elapsedMs: number) => void) | null,
  ) => void;
  _dispatch: (
    action: string,
    args: any,
    patches?: any,
    result?: any,
  ) => Promise<any>;
  _handleReceiptRejection: (
    actionName: string,
    localResult: unknown,
  ) => string[] | false;
  _handleReceiptAcknowledgement: (
    actionName: string,
    continuation: DurableCreateContinuation,
    serverResult: unknown,
    commandId: string,
  ) => void;
  dispatchErrors: number;
  // Why durable IndexedDB writes are not landing, or false while they are.
  // "stalled": a write sat past the enqueue watchdog with nothing the user can
  // do about it. "blocked": the schema upgrade is waiting on another window,
  // which the user CAN end by closing or reloading it. Delivery is unaffected
  // either way; the banner tells the user durability is degraded.
  cacheError: CacheError | null;
  journalError: JournalError | null;
  cacheMemoryOnly: boolean;
  evictedCollections: string[];
  // Cross-window replication role (store/sync-replication.ts). "host" mounts the
  // global feeders and owns IDB write-through; "follower" receives the shared
  // slice from the host instead. Defaults to host: a window with no transport
  // (mobile, SSR, share pages) or no living host behaves exactly as today.
  syncRole: "host" | "follower";
  // Last PERMANENT dispatch rejection (server ran the write and refused it) —
  // ephemeral, raw-set by the dispatch error handler; a platform-specific
  // surface (web: toast bridge in providers.tsx) turns it into user feedback.
  // Transient failures never land here: the outbox keeps re-driving those.
  lastDispatchFailure: {
    action: string;
    args: unknown;
    message: string;
    at: number;
  } | null;
  scopeMachine: Record<string, ScopeEntry>;
  removedRows: RemovedRows;
  scopeRecords: ActiveScopeRecords;
  applyRemovedRowProbe: (
    entry: RemovedRow,
    answer: Parameters<typeof applyProbeAnswer>[2],
  ) => void;
  releaseFollowerScopeRows: (keys: readonly string[]) => void;
  beginOpenScopeProbe: (collection: string, id: string) => void;
  closeRemovedScopeRow: (key: string) => void;
  demoteScopeReplica: (solo: boolean) => void;
  _demoteScopeReplica: (solo: boolean) => void;
  adoptScopeReplica: (disk: ScopeReplicaDisk) => void;
  _adoptScopeReplica: (disk: ScopeReplicaDisk) => void;
  applyReplicatedScopeCursors: (
    changes: Record<string, ScopeCursor | null>,
  ) => void;
  applyReplicatedScopeRemoval: (update: ReplicationUpdate) => void;
  applyReplicatedScopeMachine: (machine: Record<string, ScopeEntry>) => void;
  _commitScopeReplay: (write: ScopeReplicaWrite) => void;
  applyScopeReplay: (write: ScopeReplicaWrite) => void;
  restoreScopeReplay: (
    records: ActiveScopeRecords,
    machine: Record<string, ScopeEntry>,
  ) => void;
  // Ephemeral per-run counters for the sync pill's detail panel and the
  // synclog_apply metric: how many actions applied directly vs went to byIds.
  syncLogApplyStats: { direct: number; refetch: number };
  syncLogScopeStamps: Record<string, number>;
  stampSyncLogScope: (scopeKey: string) => void;
  syncLogFloorEpoch: number;
  invalidateScopeReplayFloors: () => void;
  crawlResets: Record<string, number>;
  // -- Incremental-sync watermark (IDB-persisted, keyed by "<namespace>:<wsKey>") --
  // The durable memory that makes sync local-first: `cursor` is the highest
  // `updated_at` we've synced for a workspace (the delta channels resume from it
  // instead of re-snapshotting), and `backfilledAt` records when the full
  // reconcile crawl last completed (so it runs once, then incrementally — not a
  // 4,529-row sweep on every launch). See useSyncTasks / reconcileCrawl.
  syncMeta: Record<
    string,
    {
      cursor?: number;
      backfilledAt?: number;
      resumeCursor?: string | null;
      resumeAt?: number;
      resumeSince?: number;
    }
  >;
  // -- Team activity-feed cache (IDB-persisted, keyed by team+dir) --
  feedConversations: Record<string, any[]>;
  feedHasMore: Record<string, boolean>;
  // Server-issued continuation cursor per feed key: string = resume point for
  // the next older page, null = the server confirmed true end-of-history,
  // absent = unknown (fall back to the oldest cached row).
  feedCursors: Record<string, string | null>;
  // Snapshot the live "recent" order on the first Ctrl+J/K and re-arm a thaw
  // timer on each; a no-op outside recent mode. Keeps the list from re-sorting
  // mid-navigation. See recentFreezeOrder.
  freezeRecentForNav: () => void;
  thawRecentOrder: () => void;
  setSessionTargetDevice: (id: string, deviceId: string | null) => void;
  // In-memory map: stub id → in-flight createSession dispatch promise. Lets
  // consumers await rekey directly instead of polling. Not synced/persisted.
  pendingSessionCreates: Record<string, Promise<string>>;
  // In-memory, this window only: session id → when its NEW hold ends. The
  // first send into a blank session stamps it (appendOptimisticMessage) and an
  // expired hold deletes itself (releaseExpiredNewSessionHolds). Not synced/persisted.
  newSessionHolds: Record<string, number>;

  // -- Recent projects cache --
  recentProjects: Array<{
    path: string;
    count: number;
    lastActive: number;
    team_id?: string | null;
  }>;

  // Per-machine folder lists (the device-scoped getRecentProjectPaths results),
  // so the new-session picker paints a machine's folders from cache instantly
  // instead of waiting on the scoped query round-trip. Safe to serve stale: a
  // device's cache only ever holds that same device's prior answer, so it can
  // never offer a path the target machine lacks.
  recentProjectsByDevice: Record<
    string,
    Array<{
      path: string;
      count: number;
      lastActive: number;
      suggested?: boolean;
    }>
  >;

  // -- Tier-2 store-fed surfaces (see clientSyncRegistry) --
  // Crosstalk graph snapshot (sessionThreads.listSessionThreads).
  sessionThreads: { links: any[]; nodes: any[] } | null;
  // The hosted assistant's wallet (wallet.mine); null until it first syncs.
  wallet: import("@codecast/convex/convex/lib/wallet").WalletSummary | null;
  // Aggregate fleet CPU/memory samples over the last 2h.
  sessionMetricsAggregate: Array<{
    collected_at: number;
    cpu: number;
    memory: number;
    pid_count: number;
  }> | null;
  // Sync-log catch-up distance per scope: head position minus applied cursor,
  // written by the applier (useSyncChangeFeed) at each heads fetch and zeroed
  // as each scope is replayed. Ephemeral, never persisted — a reload re-derives
  // it. With the log, THIS is what "not caught up" means on a warm cache; the
  // live first-load (`liveLoading`) only matters while a collection is cold.
  syncLogLag: Record<string, number>;

  // Progress of the full reconcile crawls (useSyncTasks / useSyncDocs), keyed by
  // scope ("tasks" | "docs"). Ephemeral UI state so any list view can show a
  // subtle "syncing N" badge and never imply the list is complete while pages
  // are still streaming in. `loaded` counts rows crawled so far this run;
  // `loading` is true until the final page lands.
  syncProgress: Record<string, { loading: boolean; loaded: number }>;
  // The Killed shelf: kills paged in on demand by the sidebar's "Load more"
  // (hooks/killedShelf.ts, listKilledSessions). Rows land in the never-prune
  // sessions cache; this holds only WHICH ids the shelf lists plus the paging
  // cursor. Ephemeral and per window — it is a reading position, not state.
  killedShelf: KilledShelf;
  // First-load state of the LIVE data subscriptions (sessions / docs / tasks),
  // keyed by scope. Deliberately separate from `syncProgress`, which tracks the
  // background reconcile crawl: that crawl pages through EVERY row at a throttled
  // pace and can run for minutes, so gating the header spinner on it kept it lit
  // ~forever. `liveLoading[scope]` is true only until the subscription delivers
  // its first payload on a cold open, then false — so the header SyncStatusChip
  // reflects "the data I'm looking at is still loading", not housekeeping.
  liveLoading: Record<string, boolean>;
  savedViews: Record<string, SavedViewRow>;
  notifications: Record<string, any>;
  // Files, commits and checks of the pull requests this window opened.
  pullRequestDetails: Record<string, PullRequestDetailRow>;
  // Cross-team mention index — lightweight per-record snapshots loaded once
  // at the app shell so @-search works for every team the user belongs to,
  // without colliding with the active-team `tasks`/`docs`/`plans` collections
  // that page views depend on.
  mentionIndex: {
    tasks: Record<string, MentionTaskItem>;
    docs: Record<string, MentionDocItem>;
    plans: Record<string, MentionPlanItem>;
  };

  // Blocked-banner revive stamps: session id → when a continue/switch was
  // requested. Local + persisted, never synced (the server's pending_api_error
  // only clears when the agent actually resumes and its output syncs back).
  blockedReviveRequestedAt: Record<string, number>;

  // -- Cached query data (local-first) --
  favorites: any[];
  bookmarks: any[];
}

// The org slice's reply bubble (orgSlice sayInThread) is this same row; the
// slice cannot import this module (it is spread into the store below), so it
// takes the writer here.
bindOptimisticMessageWriter((draft, convId, content, images, clientId) =>
  appendOptimisticMessage(draft, convId, content, images, clientId, holdInNew),
);

// How long a just-started session stays in NEW after its first send before it
// moves to the section its state names. Long enough to add a thought or fix
// the prompt without hunting for the row; short enough that NEW never fills.
export const NEW_SESSION_HOLD_MS = 30_000;

function holdInNew(draft: Draft, convId: string) {
  const until = Date.now() + NEW_SESSION_HOLD_MS;
  draft.newSessionHolds[convId] = until;
  setTimeout(releaseExpiredNewSessionHolds, until - Date.now() + 50);
}

// Drops every expired hold in one write (ids may have been rekeyed since the
// timer was armed, so it sweeps rather than naming one). Ephemeral UI state.
export function releaseExpiredNewSessionHolds() {
  const holds = useInboxStore.getState().newSessionHolds;
  const now = Date.now();
  const live = Object.entries(holds).filter(([, until]) => until > now);
  if (live.length === Object.keys(holds).length) return;
  useInboxStore.setState({ newSessionHolds: Object.fromEntries(live) });
}

// One ordered list behind every "recently visited" surface: the header
// dropdown, the command palette's top group. Entries hold ids + a label
// snapshot; display text resolves live at render (lib/recentVisits).
//   kind "session" — key is the conversation id
//   kind "view"    — key "label:<bucketId>" or "project:<name>" (chip filters)
//   kind "page"    — key "page:<path>" (in-shell tab navigation)
export type RecentVisit = {
  kind: "session" | "view" | "page";
  key: string;
  ts: number;
  label?: string;
  path?: string;
};

// Index of the timeline row the Slack-style "New" divider sits above, or -1 for
// none. The unread band is the half-open interval (seenUpToAt, enteredAt]:
//   - lower bound `seenUpToAt`  — when you last LEFT this session (frozen for
//     the visit), so the line holds its place while you read.
//   - upper bound `enteredAt`   — when you last FOCUSED this session (re-stamped
//     on every entry, incl. window-focus). Anything newer than this arrived
//     while you were here watching — your own sends, live agent replies — and
//     must NOT get a "New" line. Without this bound the first live message after
// -- Sync infrastructure --

export type MergePolicy = "replace" | "local_wins" | "set_union" | "deep_merge";
type MergeFn = (local: any, server: any, initialized: boolean) => any;
export interface MergeSpecMap {
  [key: string]: MergePolicy | MergeSpecMap | MergeFn;
}
export type MergeSpec = MergePolicy | MergeSpecMap | MergeFn;

export type SyncOpts = {
  kind?: "collection" | "singleton" | "list" | "scalar";
  // A local-first list's row identity (default `_id`): see RegistrySyncOpts.
  rowKey?: string;
  merge?: Record<string, MergeSpec>;
  altKey?: string;
  keepSelected?: string;
  transform?: (
    draft: any,
    result: any,
    incoming: any,
    initialized: boolean,
    prev?: any,
  ) => void;
  extra?: Record<string, any>;
  // When true, `incoming` is treated as a partial set of changed records:
  // missing rows in `prev` are preserved instead of being dropped. Used for
  // delta-cursor queries (e.g. tasks.webList with `since`). Soft-deletes
  // arrive as updated rows; hard deletes are NOT supported in delta mode.
  isDelta?: boolean;
  // Perf escape hatch for applySyncTable's identity reuse: by default it compares
  // ALL scalar fields, so any per-push-churning scalar would re-render the row
  // every push. List such a field here to exclude it from the version key. Safe
  // to omit — a mistake here only costs an extra render, never a dropped update.
  ignoreFields?: string[];
  // Non-scalar fields the identity reuse compares by content (a server-joined
  // object that changes with no scalar on the row: projects.line_profile).
  deepFields?: readonly string[];
  // Fields owned by a separate overlay channel (syncOverlay), not the base
  // payload. On a base sync these keep their previous (overlay-set) value rather
  // than being clobbered by the base's null — so the base list and the liveness
  // overlay can write the same rows without fighting. See sessions + syncOverlay.
  preserveFields?: readonly string[];
  // Fields REMOVED from every incoming row before the merge, whatever channel
  // delivered it — the single-writer enforcement for fields that must never
  // land on a row (the sessions projection stamps, sync-convergence C1). The
  // overlay applier splits them into the stamp buffer instead.
  stripFields?: readonly string[];
  // Delta mode normally treats absence as "unchanged", so hard deletes never
  // propagate. When the payload is the COMPLETE server set for some scope (a
  // full reconcile crawl of one workspace), pass a predicate for that scope:
  // in-scope records absent from the payload are removed via an exclude-pending
  // entry (the deletion contract the IDB diff honors). Per-call only — not for
  // SYNC_REGISTRY, since scope depends on what was crawled.
  pruneAbsentScope?: (record: any) => boolean;
  // Applied to `incoming` before the list/singleton equality bail. Use it to
  // quantize volatile fields (presence timestamps, streaming counters) whose
  // per-push value changes defeat the JSON compare even though nothing the UI
  // shows has changed — teamMembers re-pushed ~every 2s on teammates' heartbeat
  // and message-count ticks, waking every subscriber of the roster ref.
  // The second argument is the store draft, for entries that reconcile local
  // pending state against the payload (teamMembers' status overlay) — running
  // BEFORE the equality bail, unlike transform, so a protected no-op push
  // still bails instead of waking every subscriber.
  normalize?: (incoming: any, draft?: any) => any;
};

// Whether a store key has registered sync opts (store/sync-replication.ts uses
// this to decide when a replicated value needs a shape-derived kind instead).
export function hasSyncRegistryEntry(key: string): boolean {
  return !!SYNC_REGISTRY[key];
}

// Store-internal sync opts (transforms, merges, normalizers). Each entry is
// merged OVER the data-only opts registered on the collection itself
// (clientSyncRegistry `sync`), field by field: an entry here adds or overrides
// a field, never drops the registry's. A bare `decisionDetails: {}` once
// replaced its registered isDelta, so each decision a page fed evicted the
// others and the one on screen stayed "Loading the decision".
const STORE_SYNC_OPTS: Record<string, SyncOpts> = {
  // Liberal cache for the big id-keyed collections, same rule as sessions: every
  // write is a DELTA overlay. The live window AND the reconcile crawl both only
  // ADD/UPDATE — neither prunes. A row the server stops returning is never wiped
  // locally; deletions arrive as deltas (status="dropped" etc.) and are hidden by
  // read-time filters. This is the systemic guarantee that nothing can snapshot-
  // gut the cache — the root of the "tasks vanish then stream back" collapses.
  // altKey "client_key" supersedes an optimistic create-stub: the quick-add
  // writes a stub keyed by a non-Convex id carrying a minted client_key, and
  // when the server row syncs back with the same client_key the delta rekeys
  // the stub onto the real _id and drops the stub (moving its pending tombstone
  // too). webCreate is idempotent on client_key, so a retry never doubles the
  // server row either. Replaces the manual stub-adopt path.
  ...SYNC_INTAKE_SYNC_OPTS,
  ...TASKS_SYNC_OPTS,
  ...TRIGGERS_AND_MODS_SYNC_OPTS,
  ...SESSION_MARKS_SYNC_OPTS,
  ...MESSAGE_SEND_SYNC_OPTS,
  ...BUCKETS_AND_READS_SYNC_OPTS,
  // Teammate comments per conversation. isDelta so syncing one conversation's
  // thread never prunes another's; altKey "client_id" rekeys an optimistic stub
  // onto its real server row (the stub carries client_id === its own stub id).
  ...COMMENTS_SYNC_OPTS,
  // Team chat. Same delta rule as everything above — syncing one channel's page
  // never prunes another's, and a thread's replies survive a channel sync. See
  // store/chatSlice.ts for why these collections carry no pending protection.
  ...CHAT_SYNC_REGISTRY,
  // Org tree singleton (store/orgSlice.ts): strips generated_at before compare.
  ...ORG_SYNC_REGISTRY,
  ...CLIENT_STATE_SYNC_OPTS,
  ...SETTINGS_SYNC_OPTS,
  ...CALLS_SYNC_OPTS,
  ...TEAMS_SYNC_OPTS,
  // Run feeds overlay with different session budgets: a bare node keeps the
  // session another feed attached (lib/workflowRun carryNodeSessions).
  workflowRuns: {
    ...REGISTRY_SYNC_OPTS.workflowRuns,
    normalize: (rows: any, state: any) =>
      carryNodeSessions(rows, state?.workflowRuns),
  },
};

const SYNC_REGISTRY: Record<string, SyncOpts> = Object.fromEntries(
  [
    ...new Set([
      ...Object.keys(REGISTRY_SYNC_OPTS),
      ...Object.keys(STORE_SYNC_OPTS),
    ]),
  ].map((key) => [
    key,
    { ...REGISTRY_SYNC_OPTS[key], ...STORE_SYNC_OPTS[key] } as SyncOpts,
  ]),
);

const applyIncomingSyncRows = createApplyIncomingSyncRows({
  registry: SYNC_REGISTRY,
  scheduleResolvedSessionContinuations,
  scheduleResolvedChatChannelSends,
  resumePostCreateSessionIntents: () =>
    useInboxStore.getState().resumePostCreateSessionIntents(),
});

export type SessionLaunchSnapshot = {
  agent_type?: string;
  project_path?: string;
  git_root?: string;
  model?: string | null;
  effort?: string | null;
  stable_mode?: string;
  stable_exclude?: string[];
};

// Coalesce the normal caller continuation with the rekey safety net. The
// caller sends in a promise microtask after resolveSessionId; the fallback runs
// on the next task. A short in-memory window prevents a second outbox entry in
// that healthy path, while a reload intentionally forgets it and safely
// re-drives by client_id (the server deduplicates that id).
const recentlyRequestedPendingMessages = new Map<string, number>();
const PENDING_MESSAGE_REDRIVE_COALESCE_MS = 5_000;
const resolvedSessionPreparations = new Map<string, Promise<void>>();

function notePendingMessageSendRequested(clientId?: string): void {
  if (!clientId) return;
  const now = Date.now();
  recentlyRequestedPendingMessages.set(clientId, now);
  if (recentlyRequestedPendingMessages.size <= 500) return;
  for (const [id, at] of recentlyRequestedPendingMessages) {
    if (now - at > PENDING_MESSAGE_REDRIVE_COALESCE_MS) {
      recentlyRequestedPendingMessages.delete(id);
    }
  }
}

// The send args a pending optimistic row stands for, for any path that re-issues
// its send (rekey redrive, boot redrive, the bubble's Retry). Replays the exact
// bytes the original send dispatched: the server dedupes this client id by
// argument fingerprint, so a rebuilt payload (raw content without the
// mention-expansion context, or the same text without its images) is refused
// as COMMAND_ID_REUSED. `uploading` means an image has no storage id yet: the
// detached upload task that owns the row sends it once the upload settles, so
// no other path may send first — the server keeps the first row per client id,
// and a send that beats the upload lands the message without its image for good.
export function pendingRowSendArgs(message: Message): {
  content: string;
  imageIds: string[] | undefined;
  uploading: boolean;
} {
  const content = message._dispatchContent || message.content || "";
  const images = message.images || [];
  const imageIds = images
    .map((image: any) => image?.storage_id)
    .filter((id: unknown): id is string => typeof id === "string");
  return {
    content,
    imageIds: imageIds.length ? imageIds : undefined,
    uploading: images.some((image: any) => image?.uploading),
  };
}

/** How a retry of one pending send came out: `uploading` (an image is still
 *  on its way, so the upload task owns the send), `unavailable` (the server
 *  gave no answer, or the conversation could not be created), `resent` (the
 *  server no longer held the send, so it went out again; also a stub that was
 *  created and replayed), `restarted` (a hosted conversation with no server
 *  row started again from its first words), or the server's own word for a
 *  row it still holds (`pending`, `delivered`, `injected`, `cancelled`). */
export type PendingRetryStatus =
  | "uploading"
  | "unavailable"
  | "resent"
  | "restarted"
  | (string & {});

/** The one rule for sending a pending bubble again, shared by the web's
 *  bubble and the phone's. It replays the row's own send args under the same
 *  client id (pendingRowSendArgs: a rebuilt payload is refused as
 *  COMMAND_ID_REUSED), asks the server to retry the row it holds, and sends
 *  again when the server holds none. A failed bubble reads as on its way from
 *  the tap, and goes back to failed when the retry could not be made or the
 *  send was cancelled. A conversation whose create never landed has no server
 *  row to retry: a hosted one starts again from its first words
 *  (retryHostedStart), and any other re-creates its stub and replays what
 *  waits on it (healStrandedStub). Each surface keeps only how it reports the
 *  status. */
export async function retryPendingSend(
  convId: string,
  clientId: string,
  fallbackContent: string,
): Promise<PendingRetryStatus> {
  const store = useInboxStore.getState();
  const row = (store.pendingMessages[convId] ?? []).find(
    (m: Message) => m._clientId === clientId || m._id === clientId,
  );
  const send = row
    ? pendingRowSendArgs(row)
    : { content: fallbackContent, imageIds: undefined, uploading: false };
  if (send.uploading) return "uploading";
  const wasFailed = !!row?._isFailed;
  const failAgain = () => {
    if (wasFailed)
      useInboxStore.getState().markOptimisticAsFailed(convId, clientId);
  };
  if (!isConvexId(convId)) {
    const stub = store.sessions[convId] ?? store.conversations[convId];
    if (isHostedAgentType(stub?.agent_type)) {
      retryHostedStart(convId, clientId, send.content || fallbackContent);
      return "restarted";
    }
    if (wasFailed) store.markOptimisticAsRetrying(convId, clientId);
    if (await store.healStrandedStub(convId)) return "resent";
    failAgain();
    return "unavailable";
  }
  if (wasFailed) store.markOptimisticAsRetrying(convId, clientId);
  let status: string | undefined;
  try {
    status = await store.retryPendingMessage(convId, { clientId });
  } catch (error) {
    failAgain();
    throw error;
  }
  if (!status) {
    failAgain();
    return "unavailable";
  }
  if (status === "not_found") {
    useInboxStore
      .getState()
      .sendMessage(
        convId,
        send.content || fallbackContent,
        send.imageIds,
        clientId,
      );
    return "resent";
  }
  if (status === "cancelled") failAgain();
  return status;
}

export function redrivePendingMessagesFor(
  convexId: string,
  messages?: Message[],
): void {
  const store = useInboxStore.getState();
  for (const message of messages ?? store.pendingMessages[convexId] ?? []) {
    if (message._isFailed || message._isSettled || message._isLocalQueue)
      continue;
    // The interruption line an Escape paints is display only, never a send:
    // redriven, it reached the agent as a prompt (a Cursor Cloud agent opened
    // on "[Request interrupted by user]", 2026-09-29).
    if (isInterruptControlMessage(message.content)) continue;
    const clientId = message._clientId || message._id;
    const requestedAt = recentlyRequestedPendingMessages.get(clientId);
    if (
      requestedAt &&
      Date.now() - requestedAt < PENDING_MESSAGE_REDRIVE_COALESCE_MS
    )
      continue;
    const { content, imageIds, uploading } = pendingRowSendArgs(message);
    if (uploading) continue;
    if (!content.trim() && !imageIds) continue;
    store.sendMessage(convexId, content, imageIds, clientId);
  }
}

function resumePostCreateBucketIntentFor(
  convexId: string,
  explicitBucketId?: string,
): void {
  if (!isConvexId(convexId)) return;
  const store = useInboxStore.getState();
  const bucketId =
    store.sessions[convexId]?._postCreateBucketId ??
    (store.conversations[convexId] as any)?._postCreateBucketId;
  if (!bucketId) return;
  if (!isConvexId(bucketId)) return;
  // A Promise continuation captured when the session was first summoned can
  // run after the user has moved it elsewhere (or a later summon superseded
  // the focused bucket). The persisted marker is the current intent; never let
  // a stale closure recreate an older filing after that marker changed.
  if (explicitBucketId && explicitBucketId !== bucketId) return;

  const assignment = (
    Object.values(store.bucketAssignments) as BucketAssignmentItem[]
  ).find((row) => row.conversation_id === convexId);
  if (assignment && isConvexId(String(assignment._id))) {
    // Any authoritative row is newer proof than this create-time marker. It may
    // match the original bucket, or it may represent a later manual move/unfile
    // from this or another client. In either case the one-shot intent is spent.
    store._clearPostCreateBucketIntent(convexId, bucketId);
    return;
  }
  // The assignment action is durable and the server upsert is idempotent. Keep
  // the marker until an authoritative (Convex-id-keyed) assignment echo lands,
  // so a crash between this call and its outbox commit merely retries. The
  // filing replays the create's intent, not a gesture: nothing to undo.
  withoutUndo(() => store.assignSessionToBucket(convexId, bucketId));
}

function scheduleResolvedSessionContinuations(
  convexId: string,
  launchReconfigure: Record<string, any> | null,
): void {
  const prepare = new Promise<void>((resolve) => {
    setTimeout(() => {
      void (async () => {
        // If the user changed launch controls after createSession was durably
        // parked, its frozen outbox args are stale. Reconfigure the still-blank
        // real session before releasing any first-message waiter.
        if (launchReconfigure) {
          try {
            await useInboxStore
              .getState()
              .convCommand(convexId, "reconfigureSession", launchReconfigure);
          } catch (error) {
            if (!isParkedDispatchError(error)) {
              console.error(
                "[sync] failed to reconcile parked session launch preferences",
                error,
              );
            }
          }
        }

        // Generic action() edits made while the row still had a stub id were
        // protected in `pending`, but groupPatchesByTable correctly refused to
        // send a non-Convex document id. Flush those exact latest values now
        // through a named durable action (the old raw _dispatch could vanish).
        const state = useInboxStore.getState();
        resumePostCreateBucketIntentFor(convexId);
        const prefix = `conversations:${convexId}:`;
        const fields: Record<string, any> = {};
        for (const [key, entry] of Object.entries(state.pending || {})) {
          if ((entry as any).type !== "field" || !key.startsWith(prefix))
            continue;
          fields[key.slice(prefix.length)] = (entry as any).value;
        }
        if (Object.keys(fields).length > 0) {
          state.flushResolvedSessionFields(convexId, fields);
        }
      })().finally(() => {
        resolve();
        // A create dispatched while unwired rejects its in-memory Promise
        // honestly, so a caller may have stopped awaiting before the
        // by_session_id row arrived. Run the persisted-message fallback one
        // task AFTER preparation: a healthy awaitConvexId caller resumes in the
        // intervening microtask, sends normally, and records its clientId.
        setTimeout(() => {
          redrivePendingMessagesFor(convexId);
        }, 0);
      });
    }, 0);
  });
  resolvedSessionPreparations.set(convexId, prepare);
  void prepare.then(() => {
    if (resolvedSessionPreparations.get(convexId) === prepare) {
      resolvedSessionPreparations.delete(convexId);
    }
  });
}

async function awaitResolvedSessionPreparation(
  convexId: string,
): Promise<void> {
  await resolvedSessionPreparations.get(convexId);
}

/**
 * A channel create has just been superseded by its server row. Anything typed
 * into the channel while the create was in flight was dispatched with the STUB
 * channel id, and the dispatch handler refuses a stub — a refusal the outbox
 * reads as success, so it retired the entry and nothing will ever re-drive it.
 * The message would sit on screen as "pending" forever.
 *
 * Same hook, same shape and the same reason as scheduleResolvedSessionContinuations:
 * a timer, so the continuation observes the rekeyed store and dispatch stays out
 * of the incoming-data transaction. retryChatSend re-dispatches under the SAME
 * client id, which chat.sendMessage dedupes on, so a message that did somehow
 * land cannot double-post.
 */
function scheduleResolvedChatChannelSends(channelId: string): void {
  setTimeout(() => {
    const state = useInboxStore.getState();
    const messages = state.chatMessages || {};
    for (const id in messages) {
      const row = messages[id];
      if (!row || row.channel_id !== channelId || isConvexId(row._id)) continue;
      state.retryChatSend(row._id);
    }
    // The read row was written under the stub too, so the server has never been
    // told this viewer joined and read the channel they just created.
    const marker = selectChannelReadMarker(state as any, channelId);
    state.markChannelRead(channelId, marker?._id);
  }, 0);
}

export type CargoCollection =
  | "sessions"
  | "tasks"
  | "docs"
  | "plans"
  | "projects";
export type CargoItem = {
  coll: CargoCollection;
  id: string;
  fields: Record<string, any>;
  unset: string[];
};

export const useMyUserId = (): string | null => useInboxStore(myUserId);

// A field lock retired by its acknowledgement. Rows that reached the window
// while the lock still held were hidden under it (the lock's `seen`, newest
// last), and nothing delivers them again: a follower takes the page's rows
// before the host's cursor, and an ack can arrive after the cursor passed it.
// So the row takes the newest value the lock hid, unless the field moved on
// from the lock's own value. The host's log applier retires before it applies
// a range and passes `restore: false`: that range's rows land unblocked.
//
// The lock's time is remembered per field (retiredAckTs): the same write can
// still reach this window late, as a sibling's replicated mut that waited in
// the channel, and it must not put its value back over what the server has
// delivered since, under a lock no acknowledgement covers any more.
const RETIRED_ACK_LIMIT = 2000;
const retiredAckTs = new Map<string, number>();
function noteRetiredAck(key: string, ts: unknown): void {
  if (typeof ts !== "number") return;
  if (ts <= (retiredAckTs.get(key) ?? -Infinity)) return;
  retiredAckTs.delete(key);
  retiredAckTs.set(key, ts);
  while (retiredAckTs.size > RETIRED_ACK_LIMIT)
    retiredAckTs.delete(retiredAckTs.keys().next().value!);
}

function retireAckedLockInDraft(draft: any, key: string, restore = true): void {
  const entry = draft.pending[key] as any;
  delete draft.pending[key];
  noteRetiredAck(key, entry?.ts);
  if (!restore || entry?.type !== "field" || !entry.seen?.length) return;
  const newest = entry.seen[entry.seen.length - 1];
  if (sameShape(newest, entry.value)) return;
  const fieldAt = key.lastIndexOf(":");
  const storeAt = key.indexOf(":");
  if (storeAt < 0 || fieldAt <= storeAt) return;
  const row = draft[key.slice(0, storeAt)]?.[key.slice(storeAt + 1, fieldAt)];
  const field = key.slice(fieldAt + 1);
  if (!row || typeof row !== "object" || !sameShape(row[field], entry.value))
    return;
  if (newest === undefined) delete row[field];
  else row[field] = newest;
}

function retireScopeAck(
  draft: Draft,
  scopeKey: string,
  upTo: number,
  restore: boolean,
) {
  for (const [key, entry] of Object.entries(draft.pending)) {
    const ackList = (entry as any)?.ack as
      | Array<{ s: string; p: number }>
      | undefined;
    if (ackList?.some((a) => a.s === scopeKey && a.p <= upTo)) {
      retireAckedLockInDraft(draft, key, restore);
    }
  }
}

// Session ids a server-deleted prune skipped because the conversation was open;
// retried by the subscription at the end of this module once the view moves.
// One set per page, not per module evaluation: a hot swap keeps the store and
// its first subscription, which must keep seeing the set the new config writes.
const deferredDeletedSessions: Set<string> = ((
  globalThis as any
).__deferredDeletedSessions ??= new Set<string>());

// The one way a cached session row is dropped by hand: its three twins, its
// pagination, and the excludes that authorize the IDB delete and block a
// re-add. Shared by the ghost prune and the change-feed prune. An open view or
// an optimistic create is never dropped. An unsettled local message protects
// the row unless the server has proven the conversation gone (serverDeleted):
// then nothing can ever settle it, and keeping it strands a ghost (2026-10-01).
function dropSessionInDraft(
  draft: Draft,
  id: string,
  now: number,
  serverDeleted = false,
): boolean {
  if (draft.currentSessionId === id) {
    if (serverDeleted) deferredDeletedSessions.add(id);
    return false;
  }
  if (!serverDeleted && pendingRowsUnsettled(draft.pendingMessages[id]))
    return false;
  if (id in draft.pendingSessionCreates) return false;
  deferredDeletedSessions.delete(id);
  delete draft.sessions[id];
  delete draft.conversations[id];
  dropCachedMessages(draft, id);
  delete draft.pendingMessages[id];
  dropRowFieldLocks(draft, id);
  draft.pending[`sessions:${id}`] = { type: "exclude", ts: now };
  draft.pending[`conversations:${id}`] = { type: "exclude", ts: now };
  return true;
}

const decisionDeps = (get: any): DecisionsSliceDeps => ({
  dropDraft,
  deliverDecisionAnswer: (conversationId, content) => {
    const s = get();
    const clientId = s.addOptimisticMessage(conversationId, content);
    s.sendMessage(conversationId, content, undefined, clientId);
  },
});

const inboxStoreConfig = (set: any, get: any) => ({
  // -- Initial state --
  // Every registered collection starts as {} by registration alone; explicit
  // slots below only add non-collection state and typed narrowings.
  ...collectionInitialState(),
  sessions: {},
  pending: {},
  dispatchErrors: 0,
  cacheError: null,
  journalError: null,
  cacheMemoryOnly: false,
  evictedCollections: [],
  syncRole: isWindowStoreActive() ? "host" : "follower",
  lastDispatchFailure: null,
  currentSessionId: null,
  lastFocusedConversationId: null,
  collapsedSections: {},
  scheduleNavSets: null,
  inboxViewModesShown: null,
  triggerStripRequest: null,
  composerPrefill: null,
  recentFreezeOrder: null,
  viewingDismissedId: null,
  heldViewId: null,
  pendingNavigateId: null,
  renamingSessionId: null,
  pendingScrollToMessageId: null,
  pendingScrollToMessageTimestamp: null,
  pendingHighlightQuery: null,
  ...createInboxViewFiltersSlice(set, get),
  liveInboxIds: new Set<string>(),
  teamInboxIds: new Set<string>(),
  liveInboxIdList: [],
  teamInboxIdSnapshot: null,
  ...createReplicationSlice(set, get, { retiredAckTs }),
  mintRelayGrant: relayGrantAction(() => get().currentUser?._id),
  ...createRelayInboxSlice(),
  ...createRelayViewerPresenceSlice(),
  relayTokenDeltas: {},
  ...createRelayTokenDeltasSlice(),
  _lastViewedAt: {},
  _seenUpToAt: {},
  _seenMessageCount: {},

  conversations: {},
  feedConversations: {},
  feedHasMore: {},
  feedCursors: {},
  syncMeta: {},
  ...createClientStateSlice(get),

  drafts: {},
  queuedMessages: {},

  threadsCursor: { id: null },
  setThreadsCursor: (cursor: ThreadsCursor) => set({ threadsCursor: cursor }),

  ...createCommentsSlice(set, get),

  pendingSessionCreates: {},
  newSessionHolds: {},
  ...createPaletteAndFollowSlice(set, get),

  setSessionTargetDevice,
  ...createComposeSlice(set, get),
  ...createSessionSeedSlice(set, get),
  recentProjects: [],
  ...createTriggersAndModsSlice(),
  recentProjectsByDevice: {},
  sessionThreads: null,
  wallet: null,
  sessionMetricsAggregate: null,
  ...createSyncCleanupSlice(set, get, { dropSessionInDraft, SYNC_REGISTRY }),
  ...createSteerComposerSlice(get),
  ...createBucketsAndReadsSlice(get),
  ...createSessionTriageSlice(),
  ...createGestureBridgeSlice({ retireAckedLockInDraft }),
  ...createSyncAcksSlice(get, { retireAckedLockInDraft, retireScopeAck }),

  ...createScopeReplayActions(get, applyIncomingSyncRows, retireScopeAck),
  ...createScopeSubscriptionSlice(sync),
  ...createConversationEditsSlice(),
  ...createSessionMarksSlice(),

  ...approvalCardActions,
  ...createMessageSendSlice(get, { notePendingMessageSendRequested }),
  ...createSessionCommandsSlice(),
  ...createSessionCreateSlice(get, { resumePostCreateBucketIntentFor }),
  ...createSyncIntakeSlice(get, { SYNC_REGISTRY, applyIncomingSyncRows }),
  ...createNavigationSlice(set, get),

  freezeRecentForNav: () => {
    if (resolveInboxViewMode(get().clientState.ui) !== "recent") return;
    // Snapshot the live order once; later presses within the window just re-arm
    // the thaw timer so the same frozen order keeps being walked.
    if (!get().recentFreezeOrder) {
      set({
        recentFreezeOrder: get()
          .visualOrder()
          .map((s: InboxSession) => s._id),
      });
    }
    if (recentThawTimer) clearTimeout(recentThawTimer);
    recentThawTimer = setTimeout(
      () => get().thawRecentOrder(),
      RECENT_FREEZE_THAW_MS,
    );
  },

  thawRecentOrder: () => {
    if (recentThawTimer) {
      clearTimeout(recentThawTimer);
      recentThawTimer = null;
    }
    if (get().recentFreezeOrder) set({ recentFreezeOrder: null });
  },
  ...createDraftsAndQueueSlice(set, get, { holdInNew }),
  ...createSessionResolutionSlice(set, get, {
    scheduleResolvedSessionContinuations,
    awaitResolvedSessionPreparation,
    redrivePendingMessagesFor,
    resumePostCreateBucketIntentFor,
  }),

  syncProgress: {},
  killedShelf: EMPTY_KILLED_SHELF,
  liveLoading: {},
  syncLogLag: {},
  syncLogApplyStats: { direct: 0, refetch: 0 },
  syncLogFloorEpoch: 0,
  crawlResets: {},
  mentionIndex: { tasks: {}, docs: {}, plans: {} },
  savedViews: {},
  notifications: {},
  pullRequestDetails: {},

  ...createTasksSlice(set),
  ...createDocsSlice(),
  ...createPlansProjectsSlice(),

  _handleReceiptAcknowledgement: sync(function (
    this: Draft,
    actionName: string,
    continuation: DurableCreateContinuation,
    serverResult: any,
    _commandId: string,
  ) {
    if (
      actionName === "createProject" &&
      continuation.kind === "attachToInitiative"
    ) {
      acknowledgeCreateProjectAttachDraft(this, serverResult?.row);
      return;
    }
    if (seedCreatedRowDraft(this, actionName, continuation, serverResult?.row))
      return;
    if (
      actionName === "createBucket" &&
      continuation.kind === "assignBucket" &&
      typeof serverResult?.bucketId === "string"
    )
      acknowledgeCreateBucketAssignDraft(
        this,
        continuation.conversationIds,
        serverResult.bucketId,
      );
  }),

  // Receipt-backed actions return rejections as data, not thrown Convex
  // failures. The middleware invokes this local-only reducer for both a live
  // response and a boot-time replay, so an optimistic row cannot remain
  // protected after the server durably refused its command.
  _handleReceiptRejection: sync(function (
    this: Draft,
    actionName: string,
    localResult: any,
  ) {
    if (!localResult || typeof localResult !== "object") return false;

    if (actionName === "createBucket") {
      const rejected = rejectCreateBucketInDraft(
        this,
        localResult,
        get().getConvexId,
      );
      if (!rejected) return false;
      for (const conversationId of rejected.resumeConversationIds) {
        setTimeout(() => resumePostCreateBucketIntentFor(conversationId), 0);
      }
      return rejected.keys;
    }

    const createRejection = rejectCreateStubInDraft(
      this,
      actionName,
      localResult,
    );
    if (createRejection) return createRejection;

    if (actionName === "createProject") {
      return rejectCreateProjectDraft(this, localResult);
    }

    if (actionName === "deleteCallRecording") {
      return rejectDeleteCallRecording(this as any, localResult);
    }

    if (actionName === "updateBucket")
      return rejectUpdateBucketDraft(this, localResult);

    if (actionName === "assignSessionToBucket")
      return rejectAssignSessionToBucketDraft(this, localResult);

    if (
      actionName === "addComment" ||
      actionName === "askAgentInThread" ||
      actionName === "editComment" ||
      actionName === "deleteComment"
    ) {
      return rejectCommentMutationDraft(this, actionName, localResult);
    }

    return false;
  }),
  blockedReviveRequestedAt: {},

  // WORKSPACE & LAYOUT
  // =====================

  ...createWorkspaceSlice(set, get, {
    snapshotInboxViewFromDraft,
    evictFocusOutsideOrderInDraft,
    recordSessionView,
  }),

  ...createTabsSlice(),

  // =====================
  // CACHED QUERY DATA
  // =====================

  favorites: [],
  bookmarks: [],

  ...createCallsSlice(set),

  ...createTeamsSlice(get),

  ...createMessagesSlice({ holdInNew }),

  ...createSettingsSlice(),

  // =====================
  // TEAM CHAT
  // =====================
  // Collections, optimistic writers and their durable dispatch actions. Kept in
  // store/chatSlice.ts so the whole surface reads as one thing; spread here so
  // the middleware wraps every action exactly as if it were written inline.
  ...createChatSlice(set, get),

  // Org tree singleton + reshaping actions (store/orgSlice.ts), same spread rule.
  ...createOrgSlice(),

  // Initiative writes (store/initiativeSlice.ts); the collections themselves
  // are registry slots.
  ...createInitiativeSlice(),
  // Project update writes (store/projectUpdatesSlice.ts), same rule.
  ...createProjectUpdatesSlice(),
  ...createLineWorkflowSlice(),

  // Line profile edits (store/lineSlice.ts): paint projects.line_profile, ride to the daemon.
  ...createLineSlice(),
  ...createDevicesSlice(),
  // Trial cards (store/trialSlice.ts): a trial run's gate, answered on /trial.
  ...createTrialSlice(),
  ...createDecisionsSlice(decisionDeps(get)),
  ...createStacksAndGoalsSlice(),
  ...createExpectationsSlice((draft, decisionId, answer) =>
    answerDecisionDraft(draft, decisionId, answer, decisionDeps(get)),
  ),

  // Ops writes (store/opsSlice.ts): group triage, sources, app grants.
  ...createOpsSlice(),
  // Live artifact writes (store/liveArtifactsSlice.ts): element batches, drafts, checkpoints.
  ...createLiveArtifactsSlice(),
  // Meeting bot writes (store/meetingBotsSlice.ts): send to a pasted link, remove.
  ...createMeetingBotsSlice(),
  // Outside agents over MCP (store/agentConnectionsSlice.ts): disconnect from Settings.
  ...createAgentConnectionsSlice(),
});

function createInboxStore() {
  const withMiddleware = mutativeMiddleware(inboxStoreConfig);
  return create<InboxStoreState>(((set: any, get: any, api: any) => {
    // Runs before create() copies `subscribe` onto the bound hook, so React
    // subscriptions and imperative ones share one counted, foldable path.
    installStoreListenerCensus(api);
    const state = withMiddleware(set, get, api);
    state._setWriteGuard?.(
      (
        _action: string,
        _args: readonly unknown[],
        targets: readonly string[],
      ) =>
        targets.some((key) =>
          /^(tasks|docs|plans|projects|docDetails|taskComments):/.test(key),
        )
          ? writeRefusal(get().removedRows, removedRowsWindowId(), targets)
          : null,
    );
    return state;
  }) as any);
}

// -- Dev hot swap --
//
// This module exports a hook and actions, never components, so React Fast
// Refresh cannot make it an update boundary. Vite then walks the importers for
// one and finds none: lib/sounds imports the store straight back (a cycle), and
// lib/errorToast reaches src/boot.tsx, which is the entry and has no importers
// at all. The fallback is a full page reload, and that costs ~4s of Convex
// WebSocket handshake before any data comes back — for editing one action.
//
// So the module self-accepts instead. The accept call is appended by
// plugins/storeHmr.ts rather than written here, because Metro bundles this same
// file for the Expo app and Hermes cannot parse `import.meta` (same reason the
// dev console hook below reads NODE_ENV). On re-execution the surviving store is
// reused, so every importer's `useInboxStore` reference stays valid and the
// state stays in memory; _hotReplaceConfig swaps in the new action bodies.
//
// That only holds for the actions. A self-accepting module leaves its importers
// untouched, so they keep their old copy of every other export here — the
// selectors, classifySession, sortSessions and the rest. The plugin watches for
// exactly that: it fingerprints everything outside `inboxStoreConfig` below and
// reloads instead of swapping when it changes, so an edit never appears to apply
// and then quietly do nothing. Keep the two markers it splits on intact.
//
// `document` is the web/native split — React Native has no document, so a Metro
// Fast Refresh keeps the plain create() path it has always used.
const hotSwapCapable =
  process.env.NODE_ENV !== "production" && typeof document !== "undefined";
const survivingInboxStore: ReturnType<typeof createInboxStore> | undefined =
  hotSwapCapable ? (globalThis as any).__codecastInboxStore : undefined;

export const useInboxStore = survivingInboxStore ?? createInboxStore();

// An undo that restores the viewed conversation moves the pointer and the
// inbox tab with it, as every navigation commit does.
bindUndoStore({
  restoreView: (draft, field, value) => {
    if (field !== "currentSessionId") return;
    const id = typeof value === "string" ? value : null;
    recordCurrentConversationPointer(draft, id ?? undefined);
    syncActiveInboxTabPath(draft, id);
  },
  bridgeUserId: () => bridgeUserId(useInboxStore.getState()),
});

if (survivingInboxStore) {
  (survivingInboxStore.getState() as any)._hotReplaceConfig?.(inboxStoreConfig);
} else if (hotSwapCapable) {
  (globalThis as any).__codecastInboxStore = useInboxStore;
}

function cloneInitialValue<T>(value: T): T {
  if (value instanceof Set) return new Set(value) as T;
  if (value instanceof Map) return new Map(value) as T;
  if (Array.isArray(value)) return value.map(cloneInitialValue) as T;
  if (value && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(
      value as Record<string, unknown>,
    )) {
      copy[key] = cloneInitialValue(child);
    }
    return copy as T;
  }
  return value;
}

// Captured before any protected hydration. Functions remain installed in the
// middleware; every data-bearing slot returns to this account-neutral floor.
const INITIAL_INBOX_DATA = Object.fromEntries(
  Object.entries(useInboxStore.getInitialState())
    .filter(([, value]) => typeof value !== "function")
    .map(([key, value]) => [key, cloneInitialValue(value)]),
);

/** A fresh, unaliased copy of the account-neutral data floor. */
function freshInboxData(): Record<string, any> {
  return cloneInitialValue(INITIAL_INBOX_DATA);
}
// Every clear opens a new hydration epoch: a disk read that started for the
// account before it (boot hydration, a conversation's tail) finds the epoch
// moved when it resolves and lands nothing.
let hydrationEpoch = 0;
const currentHydrationEpoch = () => hydrationEpoch;
/** Synchronous gate used before an old principal store is closed or purged. */
export function clearProtectedInboxMemory(keepDispatch = false): void {
  deferredCache.resetDeferredCacheWindow();
  hydrationEpoch++;
  resetDetailPins();
  resetDetailInvalidations();
  messageWarmState.full = false;
  messageWarmState.coldIds.clear();
  messageWarmState.inlineEvictedAtCount.clear();
  messageWarmState.inFlight = new Set();
  messageWarmState.rowTried.clear();
  messageWarmState.syncedCount.clear();
  const state = useInboxStore.getState() as any;
  state._clearRuntimeBindings?.({ keepDispatch });
  const reset = freshInboxData();
  delete reset.cacheError;
  delete reset.journalError;
  delete reset.cacheMemoryOnly;
  const scopes = new Set([
    ...Object.keys(state.crawlResets ?? {}),
    ...Object.keys(state.syncMeta ?? {})
      .map(crawlWatermarkScope)
      .filter((key) => key !== null),
  ]);
  reset.crawlResets = Object.fromEntries(
    [...scopes].map((key) => [key, (state.crawlResets?.[key] ?? 0) + 1]),
  );
  // These few device layout preferences are explicitly account-neutral and
  // already mirrored to localStorage; no server or principal data is retained.
  reset.clientState = { ui: readCriticalUiPrefs() as ClientUI };
  reset.clientStateInitialized = false;
  reset.syncRole = isWindowStoreActive() ? "host" : "follower";
  // Monotonic through the reset: a bootstrap floor still in flight for the
  // old principal fences on the epoch it was cut at and must not apply into
  // this cleared store, and the next sign-in's floors must never resolve to
  // the old principal's already-applied entries.
  reset.syncLogFloorEpoch = (state.syncLogFloorEpoch ?? 0) + 1;
  useInboxStore.setState(reset);
  _idbHydrating.clear();
}

// STORE PROXY

type StoreProxy = InboxStoreState & { use: typeof useInboxStore };

export const store = new Proxy({} as StoreProxy, {
  get(_, prop) {
    if (prop === "use") return useInboxStore;
    const state = useInboxStore.getState();
    const val = (state as any)[prop];
    return val;
  },
});

// Console access in every build, dev and prod (e.g. drive deep-link
// navigation via __inboxStore.getState().requestNavigate(id, { scrollToMessageId })
// — raw setState writes to the view fields are reverted by the middleware's
// view guard; see viewNav.ts and __navLog()). Prod is where agents verify
// (`cast app` reads this handle on codecast.sh) and where live incidents get
// debugged; hiding it protected nothing, since devtools reach the store
// through React internals anyway. The window check is the only gate: this
// module is shared with the Expo app.
if (typeof window !== "undefined") (window as any).__inboxStore = useInboxStore;

// =====================
// TRACKED STORE HOOK
// =====================
// Declare what to watch, access the full state.
// Re-renders only when a dep's return value changes (Object.is).
//
//   const s = useTrackedStore([s => s.messages[id], s => s.sessions[id]]);
//   s.conversations[id]  // full state access
//   s.getSession(id)     // getters work too
//
export function resolveTrackedStoreSnapshot<S>(
  state: S,
  deps: ReadonlyArray<(s: S) => unknown>,
  prev: { deps: unknown[]; state: S } | null,
): { deps: unknown[]; state: S } {
  if (prev && deps.length === prev.deps.length) {
    for (let i = 0; i < deps.length; i++) {
      const value = deps[i](state);
      if (!Object.is(value, prev.deps[i])) {
        const next = prev.deps.slice();
        next[i] = value;
        for (let j = i + 1; j < deps.length; j++) next[j] = deps[j](state);
        return { deps: next, state };
      }
    }
    return prev;
  }
  return { deps: deps.map((dep) => dep(state)), state };
}

// A render outside the browser (the marketing prerender) reads the initial
// state instead of throwing for a missing server snapshot.
const serverSnapshot = () => useInboxStore.getInitialState();

export function useTrackedStore(
  deps: Array<(s: InboxStoreState) => any>,
): InboxStoreState {
  const prevRef = useRef<{ deps: any[]; state: InboxStoreState } | null>(null);
  let lastReadState: InboxStoreState | undefined;
  let lastReadSnapshot: InboxStoreState | undefined;
  return useSyncExternalStore(
    useInboxStore.subscribe,
    () => {
      const state = useInboxStore.getState();
      if (state === lastReadState && lastReadSnapshot) return lastReadSnapshot;
      const prev = prevRef.current;
      const snapshot = resolveTrackedStoreSnapshot(state, deps, prev);
      lastReadState = state;
      lastReadSnapshot = snapshot.state;
      if (snapshot === prev) return prev.state;
      const next = snapshot.deps;
      if (process.env.NODE_ENV !== "production" && prev) {
        // Dev-only wake audit: which dep woke this subscriber, keyed by the dep's
        // source text. Read from the console as __depChanges().
        for (let i = 0; i < next.length; i++) {
          if (!Object.is(next[i], prev.deps[i])) {
            const k = ((deps[i] as any).label ?? String(deps[i])).slice(0, 120);
            _depChanges.set(k, (_depChanges.get(k) || 0) + 1);
          }
        }
      }
      prevRef.current = snapshot;
      return state;
    },
    serverSnapshot,
  );
}
const _depChanges = new Map<string, number>();
installStoreWakeDiagnostics(
  () => useInboxStore.getState().sessions,
  sessionStructuralSig,
  _depChanges,
);

// -- Per-conversation IDB hydration (idempotent, no hooks) --
// Tracks in-flight hydrations (not "ever hydrated") so evicted conversations
// can be re-hydrated from IDB when the user switches back to them.
// Resolves true once the conversation holds messages in memory (already there,
// or restored from IndexedDB), false on a genuine cache miss or storage error.
// Callers that would otherwise fetch from the network can await this and skip
// the round-trip on a warm cache — the inbox cold-warm used to fire a
// listMessages for every row it didn't hold in MEMORY, which on a relaunch was
// all of them, even though IDB had the tail for nearly every one.
const _idbHydrating = new Map<string, Promise<boolean>>();
// Conversations whose messages were already in memory when we went to disk
// for the navigator list alone. Probed once: ensureHydrated runs on every
// ConversationView render, and a conversation with no persisted list must not
// cost an IDB read per render. Eviction drops messages and the list together,
// so the next full hydration re-reads both regardless of this set.
const _userMsgsProbed = new Set<string>();
export function ensureHydrated(convId: string): Promise<boolean> {
  return hydrateConversation(
    useInboxStore,
    convId,
    currentHydrationEpoch,
    _idbHydrating,
    _userMsgsProbed,
  );
}

// Decide what feed pagination state to persist after an older-page fetch.
// A non-null nextCursor is always trusted (the server promises continuation).
// A null cursor is only trusted as END OF HISTORY when the page carried rows:
// an unauthenticated/blipped query returns the identical empty+null shape, and
// persisting that null used to kill pagination on the device for good — the
// cursor twin of the feedHasMore latch above. `cursor: undefined` = keep the
// existing resume point.
export function feedPagePersistence(page: {
  rowCount: number;
  nextCursor: string | null;
}): {
  cursor: string | null | undefined;
  hasMore: boolean;
} {
  if (page.nextCursor != null)
    return { cursor: page.nextCursor, hasMore: true };
  if (page.rowCount > 0) return { cursor: null, hasMore: false };
  return { cursor: undefined, hasMore: false };
}

function bootPersistence() {
  return bootInboxPersistence(
    useInboxStore,
    currentHydrationEpoch,
    resolveInboxHome,
    ensureHydrated,
  );
}

/**
 * Persistence for the account this window now acts for, after a clear
 * unbound it: write-through and the outbox rebound, then hydration, which
 * serves the disk cache only to the account that owns it (idbCache).
 */
export function rebootPersistence() {
  if (isWindowStoreActive()) return bootPersistence();
}

// Once per store, not once per module evaluation: after a dev hot swap the
// surviving store is already hydrated and still holds its IDB write-through and
// outbox bindings, so running this again would re-open the database and re-seed
// state that is live.
if (!survivingInboxStore) {
  const start = () => {
    bindInboxBootLifecycle(
      useInboxStore,
      () => ++hydrationEpoch,
      currentHydrationEpoch,
      rebootPersistence,
    );
    bootPersistence();
  };
  if (isWindowStoreActive()) start();
  else subscribeWindowStoreStart(start);
}

// A server-deleted session that was open when the prune ran is dropped as soon
// as the view moves off it (dropSessionInDraft deferred it).
if (!survivingInboxStore)
  useInboxStore.subscribe((state, prev) => {
    queueMessageCacheTrim(state, prev, (released) =>
      useInboxStore.getState().trimMessageCache(released),
    );
    if (
      state.currentSessionId === prev.currentSessionId ||
      deferredDeletedSessions.size === 0
    )
      return;
    const ids = [...deferredDeletedSessions].filter(
      (id) => id !== state.currentSessionId,
    );
    if (ids.length) state.pruneGhostSessions(ids, { serverDeleted: true });
  });

// -- Simulation seams (docs/architecture/multiplayer-sim-harness.md, section 3.3) --
// The multiplayer sim runs several windows in one process, each with its own
// store instance, and swaps this module's per-window bindings around every
// turn (sim/window-slots.ts copies them). Nothing in production calls these.
export const __createInboxStoreForTests = createInboxStore;
const windowBindings = () => ({
  recentlyRequestedPendingMessages,
  resolvedSessionPreparations,
  recentThawTimer,
  _userMsgsProbed,
  _idbHydrating,
  hydrationEpoch,
  deferredDeletedSessions,
  retiredAckTs,
});
/** The live per-window bindings (collections by reference), and set() for the ones a window swaps by value. */
export const __inboxStoreWindowBindings = {
  get: windowBindings,
  set(s: ReturnType<typeof windowBindings>): void {
    ({ recentThawTimer, hydrationEpoch } = s);
  },
};
