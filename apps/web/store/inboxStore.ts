import { resetScopeCrawl } from "./scope-replay-apply";
import { revokeCachedAccess } from "./cache-access";
import { sqliteBackCursor } from "./persistence/sqlite/store-runtime";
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
import { captureError } from "../lib/analytics";
import type { CloudPlacementProgress } from "@codecast/cloud-hosts/cloudPlacementProgress";
import type {
  RewindFilesOp,
  RewindStagedMark,
} from "@codecast/daemon/rewindFiles";
import type { RoleIcon } from "@codecast/org/roleIcon";
import { withoutSecrets } from "@codecast/secrets/secretShapes";
import {
  followersSig,
  sameViewAnchor,
  type FollowerRow,
  type ViewAnchor,
} from "../lib/follow";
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
  evictDetailRows,
  queueMessageCacheTrim,
  holdsUnsentComment,
  messageWarmState,
} from "./store-eviction";
import {
  carryReleasedQueueRows,
  mergeQueueRows,
  rehold,
  reorderQueueRows,
} from "../lib/sharedQueue";
import {
  isSessionDismissed,
  isSessionKilled,
  isSessionStashed,
} from "../lib/sessionRetirement";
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
  asyncAction,
  DispatchNotWiredError,
  isParkedDispatchError,
  isRefusedDispatchError,
  sync,
  bindUndoStore,
  type DurableCreateContinuation,
} from "./mutativeMiddleware";
import { sameShape, withoutUndo } from "@platform/engine";
import {
  declareViewNav,
  freshHomeLaunchPending,
  hasViewNavigated,
  recordNavEvent,
  type ViewNavSource,
} from "./viewNav";
import {
  applySyncTable,
  applySyncRecord,
  applySyncPatch,
  applyShapeLocks,
  type PendingEntry,
} from "./syncProtocol";
import {
  expireOmittedInboxLeases,
  mergeOverlayFacts,
  overlayRowUnchanged,
} from "./inbox-overlay-facts";
import { syncTransaction } from "./syncTransaction";
import { installStoreListenerCensus } from "./storeListenerCensus";
import { installStoreWakeDiagnostics } from "./store-wake-diagnostics";
import {
  desktopPanelKind,
  isWindowStoreActive,
  subscribeWindowStoreStart,
} from "../lib/windowRole";
import { current, isDraft, original } from "mutative";
import { soundDismiss, soundKill } from "../lib/sounds";
import { noteSnapshotSync, noteAuthorizedDeletes } from "./idb-collection-diff";
import {
  DISPATCH_TABLE_MAP,
  REGISTRY_SYNC_OPTS,
  collectionInitialState,
  type RegisteredCollectionSlots,
} from "./clientSyncRegistry";

// Reverse of the registry's storeKey→server-table dispatch map, for stamping
// sync-log acks onto the pending entries a dispatched patch created (one server
// table can back several store keys — conversations backs both `sessions` and
// `conversations`).
const TABLE_TO_STORE_KEYS: Record<string, string[]> = {};
for (const [storeKey, cfg] of Object.entries(DISPATCH_TABLE_MAP)) {
  (TABLE_TO_STORE_KEYS[cfg.table] ??= []).push(storeKey);
}

import {
  broadcastGesture,
  BRIDGED_FIELDS,
  type BridgedField,
  type GestureMessage,
} from "./gestureBridge";
import { cascadeTakesDownRow } from "@codecast/inbox/closedSession";
import { type UserRest } from "@codecast/inbox/inboxProjection";

import { CONVERSATION_FIELD_TWINS } from "@codecast/sessions/conversationFields";
import {
  hasThreadState,
  answeredThreadStateFields,
} from "@codecast/sessions/threadState";
import { cloudAgentProviderOfConversation } from "@codecast/agent-clients/cloudAgents";
import { modelOptionKey } from "@codecast/agent-clients/agentClients";
import { type AgentStatus } from "@codecast/sessions/agentStatus";

import {
  closeFactsOf,
  closeSetsAside,
  nestedInFlightOf,
} from "../lib/sessionClose";
// The shared inbox projection (docs/architecture/sync-convergence.md): the
// working-set selection, fold, fact/stamp field ownership, and the epoch clock.
// Membership on this replica is the SAME selection the server scan runs.

import {
  isOrphanOrSubagent,
  isNestedIdentity,
} from "@codecast/inbox/inboxMembership";

// The declared overlays — the ONLY sanctioned local deviations from the shared
// projection (sync-convergence C5). Bounds live with the enumeration.
import {
  BLOCKED_REVIVE_TTL_MS,
  HIDDEN_OVERRIDE_SETTLE_MS,
  collectInboxOverlayDeps,
  overlaysAffecting,
  convHasPendingSend,
  pendingRowsUnsettled,
  isInterruptControlMessage,
  sessionsWithPendingSend,
  pendingSendIdsOf,
  freshReviveRequestIds,
  type DeclaredInboxOverlay,
  type InboxOverlayDeps,
} from "./inboxOverlays";
import { noteSyncApply, monotonicNow } from "./syncActivity";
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
import { nestParentIdOf } from "@codecast/convex/convex/ccAccountsShared";

export type { PendingEntry } from "./syncProtocol";

// A tracked create can outlive the UI's bounded resolver window while the
// durable outbox remains the owner of the command. Subclass the
// existing parked error so every send caller keeps the optimistic message
// pending and the normal rekey continuation can redrive it later.
export class SessionCreatePendingError extends DispatchNotWiredError {
  constructor() {
    super("createSession", true);
    this.name = "SessionCreatePendingError";
    this.message = "Session creation is still pending durable delivery";
  }
}

export async function awaitTrackedSessionCreateResult(
  create: Promise<string>,
  timeoutMs = 30_000,
): Promise<string> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      create,
      new Promise<string>((_, reject) => {
        timeout = setTimeout(
          () => reject(new SessionCreatePendingError()),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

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

import { stampSessionCommand } from "./sessionCommandStamp";
import { valueEqual } from "./sameValue";

// Imported for internal use AND re-exported so the many call sites that import
// `isConvexId` from the store keep working.
import { isConvexId } from "../lib/entityLinks";
import { wakesOnUse, type MachineCandidate } from "../lib/machinePicker";
import type { DeviceNameSource } from "@codecast/machines/deviceName";
import { projectAxisLabel } from "./workProjects";

import { isHostedAgentType } from "@codecast/agent-clients/agentClients";
import { cloudPlacementFor } from "@codecast/cloud-hosts/cloudPlacement";
import { promptTitle } from "@codecast/hosted-assistant/assistant";

/** What a conversation being started is called until its row syncs: a
 *  hosted one by the person's first words (the server stores the same
 *  placeholder), else the generic name in the agent's own words. */
/** The project a new session started with the Project toggle makes: named
 *  after its first message, in the workspace the person is in. */
/** The stub key a project started from a new-session stub carries
 *  (projects.client_key), so its synced row supersedes the stub. */
export const newProjectKeyOf = (stubId: string): string => `pjstub-${stubId}`;

/** The stub key of the project a stub's first send starts (the composer's new
 *  project switch), read before or after createSession files the stub into
 *  it; null for every other send, including later ones from the rekeyed row,
 *  which still carries `_newProject`. */
export function newProjectStartedBy(sessionId: string): string | null {
  const row = useInboxStore.getState().sessions[sessionId];
  const key = newProjectKeyOf(sessionId);
  return row?.project_id === key || (row?._newProject && !row.project_id)
    ? key
    : null;
}

/** The page of a project started from a composer, open at once on its stub
 *  key: the project page finds the row by that key before and after the
 *  server row supersedes it, then moves to the `pj-` address. */
export const newProjectHref = (clientKey: string): string =>
  `/projects/${clientKey}`;

function newProjectFor(
  s: {
    drafts: Record<string, any>;
    pendingMessages: Record<string, Array<{ role?: string; content?: string }>>;
    clientState: any;
  },
  stubId: string,
  firstMessage?: string,
) {
  // The send inserts the first message before it fires the create, and the
  // composer is already empty by then: read the message, else the draft.
  const text =
    firstMessage ??
    s.pendingMessages[stubId]?.find((m) => m.role === "user" && m.content)
      ?.content ??
    s.drafts[stubId]?.draft_message;
  const team = s.clientState?.ui?.active_team_id as string | undefined;
  // The whole first message is what the project is for until someone writes it.
  const description = text?.trim().slice(0, 2000);
  return {
    title: promptTitle(text) || "New project",
    client_key: newProjectKeyOf(stubId),
    ...(description ? { description } : {}),
    ...(team ? { team_id: team } : {}),
  };
}

function stubTitle(agentType: string, firstMessage?: string): string {
  if (!isHostedAgentType(agentType)) return "New session";
  return promptTitle(firstMessage) || "New conversation";
}
import { defaultAgentType } from "../lib/defaultAgent";
import { retryHostedStart } from "../lib/startHostedConversation";
import { divertSessionOpen } from "../lib/openIntent";
import type { PalettePick } from "../lib/palettePick";
export { isConvexId };

// Canonical entity-derivation helpers live in lib/liveEntities. Re-exported here
// so existing call sites that import from the store keep working.
export {
  resolveAssigneeInfo,
  resolveSessionAuthor,
  computePlanProgress,
  mergeLiveTasks,
} from "../lib/liveEntities";
import { isForeignSession } from "../lib/liveEntities";
import { feedCoverMetaKey } from "../lib/feedCatchup";
import { tickCoarseClocks } from "../hooks/useCoarseNow";
import {
  setSessionTargetDevice,
  stageSessionReconfigure,
} from "./session-reconfigure";
import {
  pushInboxViewHistory,
  isApplyingViewHistory,
  sameInboxView,
  type InboxViewSnapshot,
} from "../lib/inboxViewHistory";
import { sessionFocusKind, type SessionFocusKind } from "../lib/inboxRouting";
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
  bootLinkTarget,
  createTabsSlice,
  syncActiveInboxTabPath,
  type AppTab,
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
  createPlansProjectsSlice,
  rejectCreateProjectDraft,
  type MentionPlanItem,
  type PlanRef,
  type PlansProjectsSlice,
  type ProjectItem,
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
  lastTimelineMessage,
  type Message,
  type MessagesSlice,
} from "./slices/messages-slice";
import {
  CLIENT_STATE_SYNC_OPTS,
  createClientStateSlice,
  resolveCloudStartFrom,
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
import { isTriggerEditable } from "../lib/triggerEditable";
import {
  isDetailKey,
  isDetailPinned,
  resetDetailPins,
  pullRequestDetailRow,
  taskCommentsRow,
  thinPullRequestRow,
  thinTaskRow,
  type PullRequestDetailRow,
} from "../lib/detail-rows";

import { rejectCreateStubInDraft } from "./create-stub-rejection";
import {
  createScopeSubscriptionSlice,
  dropDetailsOfRemovedParents,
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

const SUMMARY_PASSTHROUGH_KEYS = [
  "short_id",
  "rewind_staged",
  "project_path",
  "git_root",
  "forked_from",
  "parent_message_uuid",
  "parent_conversation_id",
  "user_id",
  "author_name",
  "author_avatar",
  "is_anchor",
  "standing_role_id",
  "org_role_id",
] as const;

export const TRIAGE_STAMP_KEYS = [
  "inbox_dismissed_at",
  "inbox_stashed_at",
  "inbox_snoozed_until",
  "inbox_stash_hidden",
  "inbox_killed_at",
  "inbox_pinned_at",
  "inbox_adopted_at",
] as const;

// Build a session cache row from a server summary. The one rule that makes
// this sound: a key the payload does not carry stays ABSENT on the row —
// never defaulted. The inbox categorizer cannot tell "field missing" from
// "field false", so fabricating `inbox_stashed_at: null` from a projection
// that simply omitted the field would un-hide a triaged session; leaving it
// absent lets a later, richer payload (or preloadForkSessions' heal pass)
// fill it. Keys the payload DOES carry are copied even when null — an
// explicit null is a real "not stashed". Unknown extra keys on the summary
// are dropped (whitelist), so a caller spreading a fat server object can't
// smuggle a new field shape past this contract.
export function sessionRowFromSummary(summary: SessionSummary): InboxSession {
  const row = {
    _id: summary._id,
    session_id: summary.session_id || summary._id,
    title: summary.title,
    updated_at: summary.updated_at ?? summary.started_at ?? Date.now(),
    started_at: summary.started_at,
    agent_type: summary.agent_type || "claude_code",
    message_count: summary.message_count ?? 0,
    is_idle: summary.is_idle ?? true,
    has_pending: false,
  } as InboxSession;
  for (const k of SUMMARY_PASSTHROUGH_KEYS) {
    if (summary[k] !== undefined) (row as any)[k] = summary[k];
  }
  for (const k of TRIAGE_STAMP_KEYS) {
    if (summary[k] !== undefined) (row as any)[k] = summary[k] ?? null;
  }
  // The buckets read the enriched twin, so derive it the way the server does —
  // but only when the stamp was actually delivered.
  if (summary.inbox_pinned_at !== undefined)
    row.is_pinned = !!summary.inbox_pinned_at;
  if (summary.is_anchor === undefined && summary.anchor_id !== undefined)
    row.is_anchor = !!summary.anchor_id;
  return row;
}

/** The inbox row for a conversation the store does not hold, from
 *  api.conversations.getConversation: what a deep link injects and what the
 *  warm loop seeds ahead of a click. Carries the author so a teammate's
 *  session shows whose it is. */
export function sessionRowFromConversation(
  id: string,
  data: any,
): InboxSession {
  return sessionRowFromSummary({
    ...data,
    _id: id,
    author_name: data.user?.name ?? null,
  });
}

export type CurrentConversationContext = {
  conversationId?: string;
  projectPath?: string;
  gitRoot?: string;
  agentType?: string;
  source?: "inbox" | "sessions";
};

/** Every kind with an "anyone with the link" switch besides conversations. */
export type PublicShareKind = Exclude<SharedObjectKind, "message">;

/** Where each shareable kind keeps its cached rows, for the optimistic write. */
const SHARE_COLLECTIONS: Record<PublicShareKind, string[]> = {
  doc: ["docs", "docDetails"],
  plan: ["plans"],
  task: ["tasks"],
  call: [],
  project: ["projects"],
  initiative: ["initiatives"],
  decision: ["sessionDecisions", "decisionDetails", "handledDecisions"],
  stack: ["decisionStacks"],
  trigger: ["agentTasks", "foreignTriggers"],
  run: ["workflowRuns"],
  card: ["weeklyCards"],
};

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
  ORG_LENS_MODES,
  isOrgLensMode,
  groupSessionsForOrgLens,
  orgLensAvailable,
  orgLensSourcesOf,
  type OrgLensMode,
  type OrgLensSources,
} from "./orgLens";
import { patchConversationRows } from "./inbox/state/conversation-row-writes";
import {
  type SessionsProjectionSlot,
  SESSIONS_PRESERVE_FIELDS,
  SESSIONS_STRIP_FIELDS,
  SYNC_ACTIVITY_FIELDS,
  applyHeldOverlayFacts,
  type InboxProjectionStamp,
  sessionIdsWithPending,
  holdOverlayFacts,
} from "./inbox/state/held-overlay-facts";
import { reconcilePendingSendForSession } from "./inbox/state/pending-send";
import {
  assignSessionBucketDraft,
  createBucketsAndReadsSlice,
  type BucketAssignmentItem,
  type BucketItem,
  type BucketsAndReadsSlice,
} from "./slices/buckets-and-reads-slice";

import {
  pendingLaunchReconfigure,
  rekeyId,
  rekeyPending,
  launchSnapshotFromRow,
} from "./inbox/state/session-rekey";
import { sessionStructuralSig } from "./inbox/state/wake-signatures";
import {
  type ProjectFilterTerm,
  type BucketFilterTerm,
  toggleFilterTerm,
} from "./inbox/utils/manual-ordering";
import { isForeignRow, workingSetRowOf } from "./inbox/utils/row-adapters";
import { claimsViewer, isSessionHidden } from "./inbox/utils/session-classify";
import { sortSessions } from "./inbox/utils/session-rank";
import {
  type InboxWalk,
  chipProjectFilters,
  chipBucketFilters,
} from "./inbox/view/inbox-chips";
import {
  reconcileFavoritesWithLocks,
  isFavoriteInStore,
  withFavoriteMembership,
} from "./inbox/view/inbox-favorites";
import {
  type ScheduleNavSets,
  nextSessionPastRemoved,
  computeVisualOrder,
  findReusableBlankSession,
} from "./inbox/view/inbox-visual-order";
import {
  type KilledShelf,
  EMPTY_KILLED_SHELF,
} from "./inbox/view/placement-model";

// The manual sort key to give a row dropped at `insertIndex` among `orderedKeys`
// — the effective keys (manual or creation) of the OTHER rows, newest-first,
// with the dragged row already removed. A midpoint between its new neighbors
// keeps a reorder to one write; at either end it steps a gap past the edge row.
// How long after the last Ctrl+J/K before the "recent" view's live updated_at
// sort resumes (recentFreezeOrder clears). Long enough to span a burst of j/k,
// short enough that the list feels live again the moment you stop.
const RECENT_FREEZE_THAW_MS = 1800;
let recentThawTimer: ReturnType<typeof setTimeout> | null = null;

// Quick-create pre-warms a server conversation (and a daemon agent) per summon;
// without reuse, every abandoned summon strands an empty "New Session" row in
// the inbox forever. Reusing the existing blank session for the same
// project+agent makes repeated open/abandon cycles converge on ONE pre-warmed
// session — and resurfaces its draft. The server GC
// (cleanup.gcEmptyConversations) sweeps what reuse misses. The window stays
// well inside the GC's 24h grace so a reused id can never be a row the sweep
// is about to delete.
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
  showMySessions: boolean;
  setShowMySessions: (show: boolean) => void;
  // The session-list panel is showing the Favorites view (a long-term kept set,
  // grouped by project) instead of the active inbox. Reuses the same panel,
  // rows, keyboard nav and project filter — only the source set and grouping
  // differ. Mutually exclusive with the feed (showMySessions).
  showFavorites: boolean;
  setShowFavorites: (show: boolean) => void;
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
  // ── The projection stamp buffer (sync-convergence C1/C6) ──
  // Per-scope checking data from the liveness overlay: the server's run of the
  // shared module over canonical state. Keyed "mine" | `team:<teamId>` so the
  // personal and team overlays NEVER share a slot. EPHEMERAL — never persisted,
  // never merged onto session rows, read ONLY by the digest compare and the
  // recompute scheduler (a source guard bans every other reader). Facts from
  // the same payload merge onto rows; stamps land here and nowhere else.
  sessionsProjection: Record<string, SessionsProjectionSlot>;
  // The wall time the liveness facts are known current up to, while they may
  // not be current now (a launch from cache, a suspension, a dropped socket);
  // null while the feed is live. Placement reads time-driven terms (heartbeat
  // windows, trust TTLs) at this time instead of the device clock, so a row
  // keeps its last known section instead of decaying into Needs You on facts
  // the device simply has not been sent. `livenessHoldSeq` bumps on every
  // hold: only a fresh read started after the latest hold releases it.
  livenessHeldAt: number | null;
  livenessHoldSeq: number;
  holdLiveness: (at: number) => void;
  releaseLiveness: (seq: number) => void;
  // The one applier for a sessionsLiveness / teamSessionsLiveness payload:
  // splits facts (INBOX_FACT_FIELDS → merged onto session rows) from stamps
  // (INBOX_PROJECTION_FIELDS → the scope's buffer) and records the envelope
  // with a receipt time from the monotonic clock (payload age never trusts a
  // server timestamp or the device wall clock).
  applyInboxLivenessPayload: (scopeKey: string, payload: any) => void;
  // The host's projection slots, arriving over cross-window replication. The
  // receipt clock is re-stamped here: performance.now() is per window, so the
  // host's value means nothing to a follower.
  applyReplicatedProjection: (
    slots: Record<string, SessionsProjectionSlot>,
  ) => void;
  // A follower window's optimistic write, applied on the host. The host holds
  // the same field locks the follower holds, so a stale server push cannot
  // undo the write on the host before the server echoes it — the follower's
  // dispatch is the one server write; the host only mirrors its intent.
  protectReplicatedWrite: (
    key: string,
    entries: Array<{
      id: string;
      field: string;
      value: unknown;
      ts?: number;
      ack?: unknown;
    }>,
  ) => void;
  // A follower window's field writes (its action's exact patches), applied on
  // the host: the value lands on the row this window holds, under the same
  // field lock the follower holds, until the server echoes it. Rows this
  // window does not hold are skipped (the mut ships those whole).
  applyReplicatedFields: (
    key: string,
    fields: Record<string, Record<string, unknown>>,
    ts?: number,
    release?: Record<string, Record<string, unknown>>,
  ) => void;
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
  // Replace the authoritative active-inbox set (both twins) from a server
  // payload. sync(): persists, never dispatches — this is server truth.
  setLiveInboxIds: (ids: string[]) => void;
  // Team-mode analogue; teamId keys the persisted snapshot.
  setTeamInboxIds: (ids: string[], teamId: string | null) => void;
  // Clear stale ownership claims from cached foreign-run rows the live payload
  // no longer returns. Disowning is communicated only by ABSENCE (the server
  // stops returning the row rather than pushing an updated one), so the
  // never-prune cache keeps the last-seen version claiming owned_by_me forever —
  // which defeats the "mine" scope filter and, with show-old on, renders the
  // disowned session as a normal inbox card. Run on EVERY live payload.
  clearDisownedClaims: (ids: string[]) => void;
  // "Show old sessions" — a sticky per-user view preference. Lives in
  // clientState.ui.inbox_show_old (read via resolveShowOld) so it survives
  // reloads and follows the user across devices. It was ephemeral for a while:
  // the ORIGINAL synced flag merged local_wins, so one browse click became a
  // permanent all-clients cruft mode (the OFF could never propagate). The key
  // is now stamped per-key LWW (isStampedUiKey + mergeStampedBagLww), so
  // turning it off anywhere turns it off everywhere — sticky without stuck.
  setShowOldSessions: (show: boolean) => void;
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

  currentConversation: CurrentConversationContext;
  isolatedWorktreeMode: boolean;
  setIsolatedWorktreeMode: (val: boolean) => void;
  // Mirror of the composer's DERIVED cloud mode (ProjectSwitcher writes it
  // from `isCloudHost(routedMachine)` and resets it on unmount). Read by
  // nothing load-bearing: the create decides cloud-ness from the machine
  // stamped on the stub, never from this flag.
  cloudSessionMode: boolean;
  setCloudSessionMode: (val: boolean) => void;
  // While cloud mode is on, the isolated toggle drives THIS flag instead of
  // isolatedWorktreeMode: off = the session runs in the host's main checkout
  // (cloud_workspace "shared"), on (default) = its own worktree there. Reset
  // whenever cloud mode is toggled either way, so isolated is the default on
  // entering cloud mode and leaving it clears the choice; never persisted.
  cloudSharedCheckout: boolean;
  setCloudSharedCheckout: (val: boolean) => void;
  // The "start from" pick (clientUI.cloud_start_from, read through
  // resolveCloudStartFrom): the preparing laptop's checkout or origin/main.
  setCloudStartFrom: (val: "checkout" | "origin_main") => void;

  // -- Unified command palette --
  palette: {
    open: boolean;
    targets: any[];
    targetType:
      | "task"
      | "doc"
      | "plan"
      | "session"
      | "project"
      | "trigger"
      | "decision"
      | null;
    initialMode: string;
    initialQuery?: string;
    pick?: PalettePick;
  };
  // Follow mode (hooks/useFollowMode), ephemeral and per window: the teammate
  // this window mirrors, whether their view is somewhere this person cannot
  // open, who mirrors this window, and this window's place in a transcript
  // (written only while followed).
  followLeaderId: string | null;
  followBlocked: boolean;
  followedBy: FollowerRow[];
  viewAnchor: ViewAnchor | null;
  setFollowLeader: (id: string | null, opts?: { fromBridge?: boolean }) => void;
  setFollowBlocked: (blocked: boolean) => void;
  setFollowedBy: (rows: FollowerRow[]) => void;
  setViewAnchor: (anchor: ViewAnchor | null) => void;
  // `pick` opens the palette as an entity chooser (see lib/palettePick.ts):
  // the caller's title/extras on top, the usual recents + search below, and
  // the choice returned through `pick.onPick` instead of navigating.
  openPalette: (opts?: {
    targets?: any[];
    targetType?:
      | "task"
      | "doc"
      | "plan"
      | "session"
      | "project"
      | "trigger"
      | "decision";
    mode?: string;
    initialQuery?: string;
    pick?: PalettePick;
  }) => void;
  openSessionRename: (session: any) => void;
  closePalette: () => void;
  togglePalette: () => void;

  // -- New-session composers: store/composeSlice.ts (ComposeSliceState) --

  // -- Create modal --
  createModal: CreateModalKind | null;
  /** Fields the create modal should open pre-filled with — how a scoped
   *  surface (a project's task list) makes "new task" mean "new task here". */
  createModalDefaults: { project_id?: string; plan_id?: string } | null;
  openCreateModal: (
    type: CreateModalKind,
    defaults?: { project_id?: string; plan_id?: string },
  ) => void;
  closeCreateModal: () => void;

  // -- Fork navigation --
  // Forks are first-class conversations; we navigate to them by URL. No overlay state.
  optimisticForkChildren: ForkChild[];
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
  _clearPostCreateBucketIntent: (
    conversationId: string,
    bucketId: string,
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
  setEvictedCollections(keys: string[]): void;
  // Cross-window replication role (store/sync-replication.ts). "host" mounts the
  // global feeders and owns IDB write-through; "follower" receives the shared
  // slice from the host instead. Defaults to host: a window with no transport
  // (mobile, SSR, share pages) or no living host behaves exactly as today.
  syncRole: "host" | "follower";
  _applyReplicatedRemovals: (key: string, ids: string[]) => void;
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

  // -- Wrapped actions (middleware creates aliases from do_* -> *) --
  stashSession: (id: string, opts?: { hidden?: boolean }) => void;
  killSession: (id: string) => void;
  deleteSession: (id: string) => void;
  killSessions: (ids: string[]) => void;
  closeSession: (id: string) => { aside: string[] } | undefined;
  closeSessions: (ids: string[]) => { aside: string[] } | undefined;
  markSessionsDismissed: (ids: string[]) => void;
  markBlockedAcknowledged: (ids: string[]) => void;
  markBlockedReviveRequested: (ids: string[]) => void;
  clearBlockedReviveRequested: (ids: string[]) => void;
  restoreSession: (id: string) => void;
  deferSession: (id: string) => void;
  setSessionRest: (id: string, rest: UserRest) => void;
  snoozeSession: (id: string, until: number) => void;
  wakeSnoozedSession: (id: string) => void;
  pinSession: (id: string) => void;
  adoptSession: (id: string) => void;
  renameSession: (id: string, title: string) => void;
  setSessionCharacter: (
    id: string,
    next: { avatar?: string | null; name?: string | null },
  ) => void;
  setSessionCharacters: (
    entries: Array<{
      id: string;
      avatar?: string | null;
      name?: string | null;
    }>,
  ) => void;
  switchProject: (convId: string, path: string) => void;
  patchConversation: (id: string, fields: Record<string, any>) => void;
  flushResolvedSessionFields: (id: string, fields: Record<string, any>) => void;
  applyUndoPatches: (
    patches: Record<string, Record<string, Record<string, any>>>,
  ) => void;
  toggleFavorite: (id: string) => void;
  setPrivacy: (id: string, isPrivate: boolean) => void;
  /** "Anyone with the link" on (a freshly minted token) or off (null). */
  setShareLink: (id: string, token: string | null) => void;
  /** Send a guest's suggestion into the session (optionally as edited); the card leaves at once. */
  sendGuestSuggestion: (
    suggestionId: string,
    body?: string,
  ) => Promise<unknown>;
  dismissGuestSuggestion: (suggestionId: string) => void;
  /** A teammate takes back their own suggestion before the owner decides it. */
  withdrawTeamSuggestion: (
    suggestionId: string,
    conversationId: string,
  ) => void;
  /** The owner left with my suggestion waiting: take it back and send it the ordinary way. */
  sendTeamSuggestionNow: (suggestionId: string, conversationId: string) => void;
  /** A teammate's answer to the agent's open question, for the owner to submit. */
  proposeAnswer: (
    conversationId: string,
    toolUseId: string,
    body: string,
    clientKey: string,
    authorName: string,
  ) => Promise<unknown>;
  /** A teammate's allow or deny on a pending permission, for the owner to press. */
  proposePermission: (
    conversationId: string,
    permissionId: string,
    decision: "approved" | "denied",
    clientKey: string,
    authorName: string,
  ) => Promise<unknown>;
  setObjectShareLink: (
    kind: PublicShareKind,
    id: string,
    token: string | null,
  ) => void;
  dismissBrowserPaneOffer: (id: string, at: number) => void;
  setTeamVisibility: (
    id: string,
    visibility: "summary" | "full" | null,
  ) => void;
  toggleBookmark: (conversationId: string, messageId: string) => void;
  /** Answer a workflow run's open gate (a choice key or free text). */
  respondToGate: (runId: string, response: string) => void;
  // force: "Send anyway" on a message held for a dialog (delivery_force).
  retryPendingMessage: (
    convId: string,
    ref: { messageId?: string; clientId?: string; force?: boolean },
  ) => Promise<string>;
  cancelPendingMessage: (
    convId: string,
    ref: { messageId?: string; clientId?: string },
  ) => Promise<string>;
  /** `typed`: the words the person typed, passed only by the composer's own submit (server composerChannel). */
  queueMessage: (
    convId: string,
    content: string,
    clientId: string,
    typed?: string,
  ) => void;
  releaseQueued: (convId: string) => void;
  /** A refused releaseQueued: the rows it let go back in the line (lib/dispatchBinding). */
  rollbackRelease: (convId: string) => void;
  reorderQueued: (
    convId: string,
    messageId: string,
    beforeId: string | null,
  ) => void;
  mergeQueued: (convId: string, messageId: string, intoId: string) => void;
  /** `quoteIds`: the composer quotes this message carries, stamped sent by the server (quoteDrafts.ts). */
  /** `typed`: the words the person typed in the box, passed only by the composer's own submit, so the server marks that part of the send theirs (composerChannel). */
  sendMessage: (
    convId: string,
    content: string,
    imageIds?: string[],
    clientId?: string,
    quoteIds?: string[],
    typed?: string,
    observeTurn?: boolean,
  ) => void;
  // sendMessage for a conversation that may still be a local stub (a session
  // started a moment ago): resolves the real id first, then sends under the
  // same client id as the optimistic bubble.
  sendMessageWhenReady: (
    convId: string,
    content: string,
    imageIds?: string[],
    clientId?: string,
    typed?: string,
  ) => void;
  resumeSession: (convId: string) => Promise<any>;
  sendEscape: (convId: string) => Promise<any>;
  stopAndSend: (
    convId: string,
    content: string,
    clientId: string,
  ) => Promise<any>;
  hibernateSession: (
    requestId: string,
    convId: string,
    sessionId: string,
    ownerDeviceId: string,
  ) => Promise<any>;
  /** Move a Claude conversation between tmux and the Agent SDK (lib/session-commands requestBackendSwitch). */
  switchClaudeBackend: (
    requestId: string,
    convId: string,
    backend: "sdk" | "tmux",
    interrupt?: boolean,
  ) => Promise<any>;
  // Daemon commands tracked as sessionCommands rows keyed by requestId (see
  // lib/session-commands): the row paints on the call and the echo settles it.
  restartSession: (
    requestId: string,
    convId: string,
    ghost?: Record<string, unknown>,
    repair?: boolean,
  ) => Promise<any>;
  // One step of "Rewind to here" (lib/rewindFiles): the row paints at once and the daemon's reply settles it.
  rewindFiles: (
    requestId: string,
    convId: string,
    op: RewindFilesOp,
    opts?: {
      message_ts?: number;
      fingerprint?: string;
      overwrite?: boolean;
      path?: string;
      staged_id?: string;
      discard_token?: string;
    },
  ) => Promise<any>;
  // Local bookkeeping on a command row: the session was seen back (restart) or
  // the account confirmed (switch); dismiss drops a settled row from view.
  confirmSessionCommand: (requestId: string) => void;
  dismissSessionCommand: (requestId: string) => void;
  convCommand: (
    convId: string,
    command: string,
    extraArgs?: Record<string, any>,
    optimistic?: Record<string, any>,
  ) => Promise<any>;
  createSession: (opts: {
    agent_type: string;
    project_path?: string;
    git_root?: string;
    session_id?: string;
    linked_object?: { type: string; id: string };
    model?: string;
    effort?: string;
    isolated?: boolean;
    worktree_name?: string;
    stable_mode?: string;
    stable_exclude?: string[];
    target_device_id?: string;
    cloud_device_id?: string;
    cloud_workspace?: "isolated" | "shared";
    cloud_start_from?: "checkout" | "origin_main";
    agent_definition?: string;
    private?: boolean;
    first_message?: string;
    first_message_client_id?: string;
    project_id?: string;
    project_default?: boolean;
    new_project?: {
      title: string;
      client_key: string;
      description?: string;
      team_id?: string;
    };
  }) => Promise<any>;
  // Create the server session for a DEFERRED stub, sourcing project + agent from
  // the LIVE stub row (the new-session pickers write it via updateSessionProject /
  // setConversationAgent) rather than a begin-time closure. This is what makes a
  // project/agent switch made BEFORE the first send actually stick. Also stamps
  // the live `isolatedWorktreeMode` so the "isolated worktree" toggle takes effect
  // at create. `fallback` covers a stub that was somehow never seeded. Pairs with
  // beginOptimisticSession({ deferCreate })'s materialize() AND the in-app
  // self-heal create (ensureSessionCreated routes through it too).
  createSessionFromStub: (
    stubId: string,
    fallback?: {
      agentType?: string;
      projectPath?: string;
      gitRoot?: string;
      private?: boolean;
      model?: string;
      targetDeviceId?: string;
      firstMessage?: { content: string; clientId: string };
    },
  ) => Promise<any>;
  // The one true path for optimistically creating a session: stubs a local
  // conversation synchronously and rekeys it to the real Convex id when `create`
  // resolves. Every new-session entry point funnels through this so a first
  // message can never be left non-optimistic. Returns the stub id (navigate to it
  // immediately) and the in-flight create promise (await for the real id).
  // `reuse` makes repeated summons converge on the existing blank session for the
  // same project+agent instead of minting (and pre-warming) a new conversation
  // per summon — see findReusableBlankSession.
  // `deferCreate` seeds the local stub (so the popup can render + bind a draft)
  // but does NOT fire `create` until the returned `materialize()` runs — the
  // new-session popup uses it so merely opening doesn't strand a conversation on
  // Escape. `materialize()` is idempotent and returns the same `ready` promise.
  // `resumeStubId` picks an existing never-created stub (a kept compose draft)
  // back up instead of seeding a new one; its row already carries the project,
  // agent and draft.
  beginOptimisticSession: (opts: {
    agentType: string;
    projectPath?: string;
    gitRoot?: string;
    reuse?: boolean;
    deferCreate?: boolean;
    landing?: boolean;
    resumeStubId?: string;
    create: (stubId: string) => Promise<string>;
  }) => {
    stubId: string;
    ready: Promise<string>;
    materialize: () => Promise<string>;
  };
  // Ghost removal: hard-drop cached session rows nothing will re-deliver
  // (orphaned optimistic stubs). Plants the exclude pending entries that
  // authorize the IDB row delete and block re-adds.
  // serverDeleted: the server proved the conversation gone (coverage poll's
  // "missing"), so unsettled local messages no longer protect the row.
  dropRevokedConversations: (ids: string[], descendantsOnly?: boolean) => void;
  dropCachedMessagesDurably: (id: string) => void;
  pruneGhostSessions: (
    ids: string[],
    opts?: { serverDeleted?: boolean },
  ) => void;
  // Receiver for the cross-window gesture bridge — see gestureBridge.ts.
  applyGestureBridge: (msg: GestureMessage) => void;
  removeAuthorizedScopeRows: (
    collection: FeedCollection,
    ids: string[],
  ) => void;
  clearFeedExcludes: (collection: FeedCollection, ids: string[]) => void;
  releaseSettledFieldLocks: (ids: string[]) => void;
  applyHealedSessions: (ids: string[], rows: InboxSession[]) => void;
  markServerDeleted: (convId: string) => void;
  // -- Sync-log write acks (docs/architecture/sync-log-migration.md D8) --
  stampSyncAck: (
    patches: any,
    ack: Array<{ scope_key: string; position: number }>,
    sentAt: number,
    opts?: {
      local?: boolean;
      lockIds?: ReadonlySet<string> | readonly string[];
    },
  ) => void;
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
  retireAckedPending: (
    scopeKey: string,
    upTo: number,
    opts?: { restore?: boolean },
  ) => void;
  /** A follower's own write echoed by the host: its locks on these cells (and on every field of these rows) forget the host rows they recorded before. */
  forgetLockSeen: (keys: string[], rowPrefixes?: string[]) => void;
  clearSyncMeta: (key: string) => void;
  clearCrawlMetaForScope: (scopeKey: string) => void;
  // Sync-log cargo (sync-log-cargo E6): merge a patch's fields onto an existing
  // row through the pending-aware per-field merge, then drop `unset` keys. For
  // `sessions` the same fields land on the `conversations` meta twin when it
  // exists. Returns false when no base row exists (caller falls back to byIds).
  applyCargoFields: (
    coll: CargoCollection,
    id: string,
    fields: Record<string, any>,
    unset: string[],
  ) => boolean;
  applyCargoBatch: (items: CargoItem[]) => boolean[];
  // Ephemeral per-run counters for the sync pill's detail panel and the
  // synclog_apply metric: how many actions applied directly vs went to byIds.
  syncLogApplyStats: { direct: number; refetch: number };
  noteSyncLogApply: (direct: number, refetch: number) => void;
  syncLogScopeStamps: Record<string, number>;
  stampSyncLogScope: (scopeKey: string) => void;
  syncLogFloorEpoch: number;
  invalidateScopeReplayFloors: () => void;
  crawlResets: Record<string, number>;

  // -- Generic sync --
  syncTable: (field: string, incoming: any, opts?: SyncOpts) => void;
  applySyncTableRows: (field: string, incoming: any, opts?: SyncOpts) => void;
  syncRecord: (field: string, id: string, record: any) => void;
  applySyncRecordRow: (field: string, id: string, record: any) => void;
  // Local-first clear of a row's "assigned to you" ping (paired with the
  // ackSessionAssignment mutation, which the caller fires separately).
  clearAssignedPing: (conversationId: string) => void;
  syncOverlay: (
    field: string,
    overlayById: Record<string, Record<string, any>>,
  ) => void;
  syncMentionIndex: (kind: "tasks" | "docs" | "plans", items: any[]) => void;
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
  recordSyncMeta: (
    key: string,
    patch: {
      cursor?: number;
      backfilledAt?: number;
      resumeCursor?: string | null;
      resumeAt?: number;
      resumeSince?: number;
    },
  ) => void;
  // -- Team activity-feed cache (IDB-persisted, keyed by team+dir) --
  feedConversations: Record<string, any[]>;
  feedHasMore: Record<string, boolean>;
  // Server-issued continuation cursor per feed key: string = resume point for
  // the next older page, null = the server confirmed true end-of-history,
  // absent = unknown (fall back to the oldest cached row).
  feedCursors: Record<string, string | null>;
  mergeFeedConversations: (key: string, convs: any[]) => void;
  // The team feed cache only grows, so removals reach it from the sync log:
  // a member's departure (their rows leave every remaining member's cache)
  // and a scope the log can no longer vouch for (revoked, or resynced past
  // retention: the whole team's cache goes and refills from the server).
  purgeMemberTeamRows: (teamId: string, userId: string) => void;
  dropTeamFeedCache: (teamId: string) => void;
  setFeedHasMore: (key: string, hasMore: boolean) => void;
  setFeedCursor: (key: string, cursor: string | null) => void;
  sortedSessions: () => InboxSession[];
  visualOrder: () => InboxSession[];
  // The on-screen rows of one slice (InboxWalk) in render order: "yourMove"
  // is what the queue's advance walks, the sections are the jump shortcuts'
  // targets. Same verdicts as the panel, so the first entry is always the
  // first such card visible.
  walkOrder: (walk: InboxWalk) => InboxSession[];

  // -- Navigation --
  advanceToNext: () => void;
  navigateUp: () => void;
  navigateDown: () => void;
  // Snapshot the live "recent" order on the first Ctrl+J/K and re-arm a thaw
  // timer on each; a no-op outside recent mode. Keeps the list from re-sorting
  // mid-navigation. See recentFreezeOrder.
  freezeRecentForNav: () => void;
  thawRecentOrder: () => void;
  setCurrentSession: (id: string, source?: ViewNavSource) => void;
  clearSelection: () => void;
  toggleCollapsedSection: (key: string) => void;
  // Publish the schedule projection (standing sessions, runs grouped under a
  // schedule row) for keyboard nav. Ephemeral raw-set state — the schedule data
  // itself lives in the agentTasks.webList Convex subscription, never the store.
  setScheduleNavSets: (sets: ScheduleNavSets | null) => void;
  setInboxViewModesShown: (modes: readonly InboxViewMode[] | null) => void;
  setTriggerStripRequest: (req: TriggerStripRequest | null) => void;
  setComposerPrefill: (req: { convId: string; text: string } | null) => void;
  setViewingDismissedId: (id: string | null) => void;
  getCurrentSession: () => InboxSession | null;
  injectSession: (session: InboxSession) => void;
  seedSession: (session: InboxSession) => void;
  preloadForkSessions: (forks: ForkChild[], forkedFrom?: string) => void;
  updateSessionProject: (id: string, projectPath: string) => void;
  setSessionTargetDevice: (id: string, deviceId: string | null) => void;
  setConversationAgent: (id: string, agentType: string) => void;
  /** Blank session: the definition it launches as (compose "as" pill). */
  setConversationAgentDefinition: (id: string, name: string | null) => void;
  switchAgent: (currentId: string, targetAgentType: string) => string;
  // Local-only optimistic model/effort stamp (header picker / new-session
  // picker). The durable value arrives via the server: rollup echo for
  // in-place switches, reconfigure/create stamps for launches.
  setConversationModel: (
    id: string,
    opts: { model?: string | null; effort?: string | null },
  ) => void;
  // Stamp per-session stable-context launch prefs on a NEW-session stub row
  // (local-only; folded into createSession by createSessionFromStub, same
  // lifecycle as the model/effort stamps). mode: "team" | "solo" | "off";
  // exclude: conversation ids dropped from the injected feed.
  setStableContextPrefs: (
    id: string,
    prefs: { mode?: string | null; exclude?: string[] | null },
  ) => void;
  navigateToSession: (id: string, source?: ViewNavSource) => void;
  requestNavigate: (
    id: string,
    opts?: {
      scrollToMessageId?: string | null;
      scrollToMessageTimestamp?: number | null;
      highlightQuery?: string | null;
      showMySessions?: boolean;
      source?: ViewNavSource;
    },
  ) => void;
  touchMru: (id: string) => void;
  markKilling: (id: string) => void;

  // -- Metadata --
  setCurrentConversation: (ctx: CurrentConversationContext) => void;
  clearCurrentConversation: () => void;

  // -- Drafts --
  setDraft: (id: string, fields: Record<string, any>) => void;
  setSessionHasDraft: (id: string, has: boolean) => void;
  setSessionNewProject: (id: string, on: boolean) => void;
  getDraft: (id: string) => Record<string, any> | undefined;
  moveDraft: (fromId: string, toId: string) => void;
  clearDraft: (id: string) => void;
  clearDraftFinal: (id: string) => void;

  // -- Queued messages --
  getQueuedMessages: (id: string) => string[];
  setQueuedMessagesFor: (id: string, list: string[]) => void;
  takeQueuedMessage: (
    id: string,
  ) => { content: string; clientId: string } | undefined;

  // -- Session ID resolution --
  resolveSessionId: (sessionId: string, convexId: string) => void;
  getConvexId: (id: string) => string | undefined;
  resolveLiveSessionId: (id: string) => string;
  // Resolve a (possibly still-being-created) session to its real Convex id,
  // awaiting the in-flight createSession dispatch / polling the rekey. Usable
  // from non-React code (background senders) since it only reads store state.
  awaitConvexId: (id: string) => Promise<string>;
  // In-memory map: stub id → in-flight createSession dispatch promise. Lets
  // consumers await rekey directly instead of polling. Not synced/persisted.
  pendingSessionCreates: Record<string, Promise<string>>;
  // In-memory, this window only: session id → when its NEW hold ends. The
  // first send into a blank session stamps it (appendOptimisticMessage) and an
  // expired hold deletes itself (releaseExpiredNewSessionHolds). Not synced/persisted.
  newSessionHolds: Record<string, number>;
  trackSessionCreate: (stubId: string, promise: Promise<string>) => void;
  awaitSessionCreate: (stubId: string) => Promise<string> | undefined;
  // Re-create a stub whose createSession was given up (outbox cap / lost to a
  // reload), reusing the stub row's own fields. Idempotent client- and
  // server-side; returns the resolved real id.
  ensureSessionCreated: (id: string) => Promise<string>;
  // Re-create a stranded stub AND re-send the messages queued into it while it
  // had no server conversation. Returns the real id, or null if the create
  // still hasn't landed. Drives the heal-on-load sweep.
  healStrandedStub: (stubId: string) => Promise<string | null>;
  // Hydration safety net for the tiny crash window after a stub rekeyed but
  // before its first-message fallback could enqueue. Safe on every boot because
  // sendMessage is idempotent on the persisted client id.
  redrivePendingMessages: () => Promise<void>;
  resumePostCreateSessionIntents: () => void;

  // -- Fork navigation --
  addOptimisticFork: (fork: ForkChild) => void;
  pruneOptimisticForks: (serverIds: Set<string>) => void;
  resolveForkSessionId: (sessionId: string, convexId: string) => void;
  // Roll back a locally seeded fork stub after the server fork failed: drops the
  // stub's rows and returns focus to the parent conversation.
  discardForkStub: (stubId: string, parentId?: string) => void;

  // -- Saved views --
  createSavedView: (opts: {
    name: string;
    page: "tasks" | "docs" | "plans" | "decisions" | "workspace";
    prefs: any;
    shared?: boolean;
    icon?: string;
    client_key?: string;
    team_id?: string;
  }) => any;
  updateSavedView: (id: string, fields: Record<string, any>) => void;
  deleteSavedView: (id: string) => void;
  /** Turn a mod on or off (lib/mods). The running set follows the row at once. */
  setModEnabled: (id: string, enabled: boolean) => void;
  setModLocalDevice: (id: string, device: string, on: boolean) => void;
  /** Create an object of a mod-declared kind; a stub row renders at once and the server row supersedes it. */
  createModObject: (opts: {
    prefix: string;
    title: string;
    status?: string;
    fields?: Record<string, unknown>;
    body?: string;
    team_id?: string;
    client_key?: string;
  }) => any;
  updateModObject: (
    id: string,
    patch: {
      title?: string;
      status?: string;
      fields?: Record<string, unknown>;
      body?: string;
      archived?: boolean;
    },
  ) => void;

  // -- Recent projects cache --
  recentProjects: Array<{
    path: string;
    count: number;
    lastActive: number;
    team_id?: string | null;
  }>;
  setRecentProjects: (
    projects: Array<{
      path: string;
      count: number;
      lastActive: number;
      team_id?: string | null;
    }>,
  ) => void;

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
  setRecentProjectsForDevice: (
    deviceId: string,
    projects: Array<{
      path: string;
      count: number;
      lastActive: number;
      suggested?: boolean;
    }>,
  ) => void;

  /** A standing agent's clean chat: its thread reads as a chat, and it is re-sent its opening to talk that way (anchors.setCleanChat). */
  setAnchorCleanChat: (anchorId: string, on: boolean) => void;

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
  // Trigger verbs. Local-first: flip the agent_tasks row on the draft, ride a
  // named dispatch side effect to the real mutation.
  triggerAction: (
    taskId: string,
    verb: "pause" | "resume" | "runNow" | "cancel" | "reactivate",
    /** runNow only: a focus for that one run (@codecast/org/orgReview ORG_REVIEW_FOCUSES). */
    focus?: string,
  ) => void;
  deleteTrigger: (taskId: string) => void;
  /** Attach a source to a project (projectSources.webAddSource): a channel, or an event by name. Paints a stub keyed by `clientKey`. */
  addProjectSource: (
    projectId: string,
    source: { channel_id?: string; event?: string; title: string },
    clientKey: string,
  ) => void;
  /** A hosted conversation's Stop: the row settles at once, and the engine
   *  ends its running turn (dispatch stopHostedTurn). */
  stopHostedTurn: (conversationId: string) => void;
  // A recurring trigger's cadence, changed in place (the org page's area rows
  // and the Head of People's review, org-staffing.md S29): the row's interval
  // flips on the draft, the named side effect runs agentTasks.webUpdate.
  setTriggerInterval: (taskId: string, intervalMs: number) => void;
  // The triggers page's edit form: prompt, title and schedule in one gesture.
  // False when the trigger already ran or ended (the server refuses those).
  editTrigger: (taskId: string, fields: TriggerEdit) => boolean;
  // Remove rows from a NON-localFirst collection without planting tombstones —
  // for transient per-scope collections whose server answer of "nothing" is
  // itself the deletion (pendingMessageStatus). A localFirst collection must
  // delete through an action() so the exclude tombstone lands.
  dropRows: (key: string, ids: string[]) => void;

  // -- Active project scope (non-persisted, resets on reload) --
  // The project filter is a LIST like the label filter: this head chip plus
  // the shift-added tail (see chipProjectFilters). Mutually exclusive with the
  // label axis — the chip row is ONE filter.
  activeProjectPath: string | null;
  activeProjectFilter: string | null;
  setActiveProjectFilter: (
    name: string | null,
    path?: string | null,
    exclude?: boolean,
    extras?: ProjectFilterTerm[],
  ) => void;
  // Shift-added project terms beyond the head chip, each with its own polarity.
  // Invariant: nonempty only while activeProjectFilter is set (the setters
  // keep it), so head-only readers never see a filter they can't represent.
  extraProjectFilters: ProjectFilterTerm[];
  // The shift-click gesture on a project chip — the twin of toggleBucketFilterTerm.
  toggleProjectFilterTerm: (
    name: string,
    path: string | null,
    exclude: boolean,
  ) => void;
  // Whether the HEAD chip (project or bucket) is in exclude mode —
  // "everything but this" instead of "only this". Click toggles include;
  // exclude is entered only via ⌥/Alt-click or the chip's context menu.
  chipFilterExclude: boolean;

  // Mutually exclusive with activeProjectFilter: the chip row is ONE filter
  // axis. The label filter itself is a LIST — this head chip plus the
  // shift-added tail below (see chipBucketFilters).
  activeBucketFilter: string | null;
  setActiveBucketFilter: (
    bucketId: string | null,
    exclude?: boolean,
    extras?: BucketFilterTerm[],
  ) => void;
  // Shift-added label terms beyond the head chip, each with its own polarity.
  // Invariant: nonempty only while activeBucketFilter is set (the setters keep
  // it), so head-only readers never see a filter they can't represent.
  extraBucketFilters: BucketFilterTerm[];
  // The shift-click gesture: toggle one label term in/out of the filter list.
  // No active label filter → behaves like a plain click (becomes the head).
  toggleBucketFilterTerm: (bucketId: string, exclude: boolean) => void;
  // Panel view mode with back-compat for the pre-bucket inbox_flat_view bool.
  inboxViewMode: () => InboxViewMode;
  setInboxViewMode: (mode: InboxViewMode) => void;
  cycleInboxViewMode: () => void;
  /** Drag-to-reorder in the "time" view: pin each id at its key (epoch-ms
   *  space). Several cards' sort keys in one write: one drag, one undo entry. */
  setSessionManualOrders: (keys: Record<string, number>) => void;

  // -- Recently visited (sessions, chip views, pages) — newest first --
  recentVisits: RecentVisit[];
  recordRecentVisit: (visit: Omit<RecentVisit, "ts">) => void;
  /** The Threads page's session read mark: "seen up to the current message
   *  count". Local only — a session's read state never dispatches. */
  markSessionSeen: (id: string) => void;

  /** Bind (or wake, or put to sleep) the session that owns a pull request
   *  (prShepherd.setShepherd), painted on the pullRequests row at once. */
  setPrShepherd: (
    prId: string,
    conversationId: string | undefined,
    enabled: boolean,
  ) => void;

  // Mark a live subscription's cold-open first-load (see `liveLoading`).
  setLiveLoading: (scope: string, loading: boolean) => void;
  // Sync-log catch-up distance per scope: head position minus applied cursor,
  // written by the applier (useSyncChangeFeed) at each heads fetch and zeroed
  // as each scope is replayed. Ephemeral, never persisted — a reload re-derives
  // it. With the log, THIS is what "not caught up" means on a warm cache; the
  // live first-load (`liveLoading`) only matters while a collection is cold.
  syncLogLag: Record<string, number>;
  setSyncLogLag: (scope: string, lag: number) => void;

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

  // -- Message queue --
  sessionsWithQueuedMessages: Set<string>;
  setSessionHasQueuedMessages: (sessionId: string, hasQueued: boolean) => void;

  // Blocked-banner revive stamps: session id → when a continue/switch was
  // requested. Local + persisted, never synced (the server's pending_api_error
  // only clears when the agent actually resumes and its output syncs back).
  blockedReviveRequestedAt: Record<string, number>;

  clearTombstones: (
    table: "savedViews" | "signals" | "sessionDecisions",
  ) => void;
  /** Asks the server to index a long conversation's prompts for the navigator; nothing to paint (getUserMessages switches to the index when it finishes). */
  requestNavPromptIndex: (conversationId: string, shareToken?: string) => void;
  /** A replay's capture ran past its stored length: the server reads the capture and keeps the longer length. Nothing to paint until it does. */
  checkReplayCaptureLength: (replayId: string) => void;
  publishToDirectory: (opts: {
    conversation_id: string;
    title: string;
    description?: string;
    tags?: string[];
  }) => Promise<any>;

  // -- Cached query data (local-first) --
  favorites: any[];
  bookmarks: any[];

  // -- Selectors --
  getSession: (id: string) => InboxSession | undefined;
}

// A queue row in the conversation's pending status row, the one home of
// queue rows: the line shows the new entry at once, and the server's push of
// the real row replaces it.
function draftQueuedRow(
  draft: Draft,
  convId: string,
  content: string,
  clientId: string,
): void {
  const me = draft.currentUser as any;
  const status = ((draft as any).pendingMessageStatus[convId] ??= {
    _id: convId,
    conversation_id: convId,
  });
  status.inflight = [
    ...(status.inflight ?? []),
    {
      message_id: clientId,
      client_id: clientId,
      created_at: Date.now(),
      status: "held",
      queued: true,
      content,
      from_user_id: me?._id ? String(me._id) : undefined,
      from_name: me?.name || me?.email?.split("@")[0],
      from_image: me?.image || me?.github_avatar_url,
    },
  ];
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

// Record that the user switched INTO session `id`. The single source of truth
// for "last viewed", called from EVERY navigation primitive so a visit is
// recorded no matter how a session was opened (inbox click, deep-link, ?s=,
// popstate, Tab palette, dedicated session window, desktop window-focus). Must
// run while `prevId` still holds the session being left (i.e. before the caller
// reassigns currentSessionId/sidePanelSessionId).
//
//   - _lastViewedAt[id] -> now: entered-at, drives MRU order. Only ever bumped
//     here, so the session you just opened is always strictly the most recent.
//   - _seenUpToAt[prevId] -> now: leaving the previous session means you've now
//     seen everything in it; advancing here (and NOT for `id`) is what keeps the
//     "New" divider for `id` frozen at where you left off last time.
function recordSessionView(draft: any, id: string, prevId?: string | null) {
  if (!id) return;
  const now = Date.now();
  if (prevId && prevId !== id) {
    draft._seenUpToAt[prevId] = now;
    // Snapshot what you'd seen by the time you left, so a branch chip's unread
    // badge counts only what arrived afterward. Prefer the freshest count we
    // hold for prevId; if we have none, leave any prior cursor untouched.
    const seenCount =
      draft.conversations[prevId]?.message_count ??
      draft.sessions[prevId]?.message_count;
    if (typeof seenCount === "number")
      draft._seenMessageCount[prevId] = seenCount;
  }
  draft._lastViewedAt[id] = now;
  // Unified recents (header dropdown + palette). Title snapshot is only a
  // fallback for sessions that later leave the store — display resolves live.
  const title = draft.sessions[id]?.title ?? draft.conversations[id]?.title;
  recordVisitInDraft(draft, {
    kind: "session",
    key: id,
    label: title || undefined,
  });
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

const RECENT_VISITS_CAP = 30;

function recordVisitInDraft(draft: any, visit: Omit<RecentVisit, "ts">) {
  // History traversal re-applies view filters through the same setters that
  // record visits — replaying the past must not rewrite the recents order.
  if (isApplyingViewHistory()) return;
  const list: RecentVisit[] = draft.recentVisits ?? [];
  // A page is one place whatever its query says (a search's terms, a
  // canonicalized deep link): the newest spelling replaces the older.
  const pageOf = (v: Omit<RecentVisit, "ts">) =>
    v.kind === "page" ? (v.path ?? v.key.slice(5)).split(/[?#]/)[0] : null;
  const page = pageOf(visit);
  const next = list.filter(
    (v) => v.key !== visit.key && (page === null || pageOf(v) !== page),
  );
  next.unshift({ ...visit, ts: Date.now() });
  if (next.length > RECENT_VISITS_CAP) next.length = RECENT_VISITS_CAP;
  draft.recentVisits = next;
}

// The store's current view settings as a history snapshot (lib/inboxViewHistory).
function snapshotInboxViewFromDraft(draft: any): InboxViewSnapshot {
  const ui = draft.clientState?.ui ?? {};
  // Extras copy to plain objects: the snapshot lands in history.pushState,
  // which structured-clones — never hand it live draft proxies.
  const extras: BucketFilterTerm[] = (draft.extraBucketFilters ?? []).map(
    (t: BucketFilterTerm) => ({ id: t.id, exclude: !!t.exclude }),
  );
  const projectExtras: ProjectFilterTerm[] = (
    draft.extraProjectFilters ?? []
  ).map((t: ProjectFilterTerm) => ({
    id: t.id,
    path: t.path ?? null,
    exclude: !!t.exclude,
  }));
  return {
    bucket: draft.activeBucketFilter ?? null,
    project: draft.activeProjectFilter ?? null,
    projectPath: draft.activeProjectPath ?? null,
    exclude: !!draft.chipFilterExclude,
    ...(extras.length ? { extras } : {}),
    ...(projectExtras.length ? { projectExtras } : {}),
    mode: ui.inbox_view_mode ?? (ui.inbox_flat_view ? "time" : "grouped"),
  };
}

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

function applyMerge(
  local: any,
  server: any,
  spec: MergeSpec,
  initialized: boolean,
): any {
  if (typeof spec === "function") return spec(local, server, initialized);
  if (typeof spec === "string") {
    switch (spec) {
      case "replace":
        return server;
      case "local_wins":
        if (!initialized || local == null) return server;
        if (
          typeof local === "object" &&
          typeof server === "object" &&
          !Array.isArray(local) &&
          !Array.isArray(server)
        ) {
          return { ...server, ...local };
        }
        return local;
      case "set_union":
        return [...new Set([...(server ?? []), ...(local ?? [])])];
      case "deep_merge":
        if (
          local != null &&
          server != null &&
          typeof local === "object" &&
          typeof server === "object" &&
          !Array.isArray(local) &&
          !Array.isArray(server)
        ) {
          return { ...local, ...server };
        }
        return server ?? local;
      default:
        return server;
    }
  }
  const result = { ...server };
  let allSame = local != null && typeof local === "object";
  for (const [key, fieldSpec] of Object.entries(
    spec as Record<string, MergeSpec>,
  )) {
    result[key] = keepLocalIfEqual(
      local?.[key],
      applyMerge(local?.[key], server?.[key], fieldSpec, initialized),
    );
    if (allSame && result[key] !== local[key]) allSame = false;
  }
  if (allSame) {
    // Every merged sub-bag kept its local identity; the remaining (unspec'd)
    // keys decide whether the whole doc is a no-op push.
    for (const key of new Set([
      ...Object.keys(result),
      ...Object.keys(local),
    ])) {
      if (key in (spec as object)) continue;
      if (!valueEqual(result[key], local[key])) {
        allSame = false;
        break;
      }
    }
    if (allSame) return local;
  }
  return result;
}

// Merge outputs are freshly built objects even when nothing inside them changed
// (a clientState push touched current_conversation_id, not ui). Handing back
// the previous reference for a value-equal sub-bag keeps every `s.clientState.ui`
// subscriber asleep — the inbox panel re-rendered in full on each such push.
function keepLocalIfEqual<T>(local: T, merged: T): T {
  return local != null && merged !== local && valueEqual(local, merged)
    ? local
    : merged;
}

// Whether a store key has registered sync opts (store/sync-replication.ts uses
// this to decide when a replicated value needs a shape-derived kind instead).
export function hasSyncRegistryEntry(key: string): boolean {
  return !!SYNC_REGISTRY[key];
}

// The collections whose rows the server sends with fields no list draws
// (lib/detailRows): a task's comment thread, a pull request's files, commits
// and checks. syncTable and syncRecord are the one way a row enters either
// collection, whichever channel sent it (a list, the crawl, the sync log's
// refetch, a detail query, another window), so the split is made there: the
// row lands thin, and what it carried refreshes the detail row when the store
// already holds one. A detail row is first written by the surface that shows
// it (useSyncTaskDetail, useSyncTaskThreads, useSyncPullRequest), never here,
// so the detail collections hold only what was opened.
type DetailSplit = {
  key: "taskComments" | "pullRequestDetails";
  thin: (row: any) => any;
  detail: (row: any, prev: any, now: number) => { _id: string } | null;
};
const DETAIL_SPLITS: Record<string, DetailSplit> = {
  tasks: { key: "taskComments", thin: thinTaskRow, detail: taskCommentsRow },
  pullRequests: {
    key: "pullRequestDetails",
    thin: thinPullRequestRow,
    detail: pullRequestDetailRow,
  },
};

/** `rows` as their collection stores them, and the detail rows to refresh. Hands `rows` back when none carried detail. */
function splitDetailRows(
  split: DetailSplit,
  rows: any[],
  held: Record<string, any> | undefined,
): { rows: any[]; details: any[] } {
  let thin: any[] | null = null;
  const details: any[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const slim = split.thin(row);
    if (slim === row) continue;
    (thin ??= rows.slice())[i] = slim;
    const prev = held?.[String(row._id)];
    const detail = prev ? split.detail(row, prev, Date.now()) : null;
    if (detail) details.push(detail);
  }
  return { rows: thin ?? rows, details };
}

// Store-internal sync opts (transforms, merges, normalizers). Each entry is
// merged OVER the data-only opts registered on the collection itself
// (clientSyncRegistry `sync`), field by field: an entry here adds or overrides
// a field, never drops the registry's. A bare `decisionDetails: {}` once
// replaced its registered isDelta, so each decision a page fed evicted the
// others and the one on screen stayed "Loading the decision".
const STORE_SYNC_OPTS: Record<string, SyncOpts> = {
  sessions: {
    altKey: "session_id",
    keepSelected: "currentSessionId",
    // Liberal cache: the live listInboxSessions window syncs as a DELTA overlay
    // (like tasks/docs), so a session the server stops returning is NOT pruned
    // locally — the inbox accumulates across syncs and across cold-open reloads.
    // Sessions leave only on an explicit gesture: a dismissal (an in-window
    // update that overlays here, including one made on another device) re-buckets
    // them, and a kill removes them via an exclude-pending entry. Without this the
    // snapshot prune mirrored the server's narrow recent-window and evicted older
    // (especially dismissed) sessions on every sync and every reload.
    isDelta: true,
    // Heartbeat-derived FACTS ride the liveness overlay (the one fact writer,
    // sync-convergence C1); the base channels carry null for them, so preserve
    // the overlay's value instead of clobbering it between overlay ticks. The
    // list is DERIVED from the shared INBOX_FACT_FIELDS constant — the server
    // strip list derives from the same one, and a signature test pins both.
    preserveFields: SESSIONS_PRESERVE_FIELDS,
    // The projection stamps never land on a session row from ANY channel; the
    // overlay applier routes them into sessionsProjection instead.
    stripFields: SESSIONS_STRIP_FIELDS,
    transform(draft, table, incoming) {
      // Every push carries the whole live window (~800 rows), and a read
      // through the draft allocates a child draft per row that the commit then
      // walks: reading conversations and messages that way made a push that
      // changed nothing cost hundreds of ms. Decide on the plain base state and
      // touch the draft only for the rows that change.
      const base = (isDraft(draft) ? original(draft) : draft) as typeof draft;
      for (const s of incoming as any[]) {
        if (!base.conversations[s._id] && !draft.conversations[s._id])
          draft.conversations[s._id] = { _id: s._id };
        if (!base.pendingMessages[s._id]?.length) continue;
        reconcilePendingSendForSession(
          draft.pendingMessages,
          s._id,
          (table[s._id] as InboxSession | undefined) ?? s,
          draft.currentSessionId,
          base.messages[s._id],
          draft,
        );
      }
      if (
        !draft.currentSessionId &&
        !draft.showMySessions &&
        Object.keys(table).length > 0 &&
        draft.clientStateInitialized &&
        !hasViewNavigated() &&
        !freshHomeLaunchPending()
      ) {
        // A URL that names a conversation owns the view (bootLinkTarget).
        const linked = bootLinkTarget(table);
        if (linked !== undefined) {
          if (linked) {
            declareViewNav("adopt");
            draft.currentSessionId = linked;
          }
          return;
        }
        // The fleet board is the home surface: when it's the resolved inbox
        // home, boot lands on the board (showMySessions) instead of adopting a
        // conversation — "what is happening" before "where was I". A deep link
        // or any real navigation still wins (hasViewNavigated above).
        if (resolveInboxHome(draft.clientState.ui) === "board") {
          draft.showMySessions = true;
          return;
        }
        // Prefer this client's OWN last position. The per-user synced pointer
        // is consulted only by a client that has never had one (fresh
        // profile): any other client — another device, an agent-driven tab —
        // can move the synced value, so adopting it on a client with history
        // is the "jumps to a random session" bug. A client whose own position
        // is gone from the table falls to the top of the inbox, never to the
        // synced pointer.
        const persisted =
          draft.lastFocusedConversationId ??
          draft.clientState.current_conversation_id;
        const sorted = sortSessions(table as Record<string, InboxSession>);
        declareViewNav("adopt");
        draft.currentSessionId =
          persisted && table[persisted] ? persisted : (sorted[0]?._id ?? null);
      }
    },
  },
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
  ...TASKS_SYNC_OPTS,
  // NOT delta: savedViews.webList returns the complete visible set on every
  // push, so absence means removed. Delta mode would treat a deleted or
  // un-shared view as "unchanged" and leave it on the rail forever.
  savedViews: { altKey: "client_key" },
  // NOT delta: modObjects.webList is the complete visible set. altKey retires
  // an optimistic create stub when the server row with its client_key lands.
  modObjects: { altKey: "client_key" },
  // altKey supersede for optimistic create-stubs: the incoming server row with
  // the same name rekeys the stub away (names are per-user and practically
  // unique; a rare duplicate-name create just retires the stub onto the older
  // row while the new server row arrives alongside).
  buckets: { isDelta: true, altKey: "name" },
  // Optimistic first-assignments add a local stub row keyed `bucketassign-<convId>`;
  // altKey rekeys that stub onto the server's real (user, conversation) row when
  // it syncs — the same supersede machinery session create-stubs ride.
  bucketAssignments: { isDelta: true, altKey: "conversation_id" },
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
  // capabilityState / capabilityBindings: registered on the collection.
  // Crosstalk graph: the server stamps generatedAt on every execution, which
  // would defeat the singleton's equality bail and wake subscribers on every
  // no-op push. Strip it before the compare.
  sessionThreads: {
    kind: "singleton",
    normalize: (v: any) =>
      v && typeof v === "object"
        ? { links: v.links ?? [], nodes: v.nodes ?? [] }
        : v,
  },
  ...CLIENT_STATE_SYNC_OPTS,
  ...SETTINGS_SYNC_OPTS,
  ...CALLS_SYNC_OPTS,
  ...TEAMS_SYNC_OPTS,
  favorites: {
    kind: "list",
    normalize: (list: any, state: any) =>
      reconcileFavoritesWithLocks(list ?? [], state),
  },
  // Run feeds overlay with different session budgets: a bare node keeps the
  // session another feed attached (lib/workflowRun carryNodeSessions).
  workflowRuns: {
    ...REGISTRY_SYNC_OPTS.workflowRuns,
    normalize: (rows: any, state: any) =>
      carryNodeSessions(rows, state?.workflowRuns),
  },
  // "Send now" lets the queued rows go on the draft; a push computed before
  // the release reached the server, still saying held, keeps them let go
  // (lib/sharedQueue carryReleasedQueueRows). A refusal puts them back
  // (rollbackRelease).
  pendingMessageStatus: {
    ...REGISTRY_SYNC_OPTS.pendingMessageStatus,
    normalize: (rows: any, state: any) =>
      carryReleasedQueueRows(rows, state?.pendingMessageStatus),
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

// A draft lives in `drafts` and its clientState mirror; a null in the mirror
// is the tombstone that keeps a merge from bringing it back.
function dropDraft(draft: Draft, id: string) {
  delete draft.drafts[id];
  if (!draft.clientState.drafts) draft.clientState.drafts = {};
  draft.clientState.drafts[id] = null;
}

// Record "where the user is" in two places with one gate:
//
// - `lastFocusedConversationId` — THIS client's own memory, persisted locally
//   (IDB meta), never synced. It is the boot-restore source: each client
//   returns to its own last position, so no other client can teleport it.
// - `clientState.current_conversation_id` — the per-user synced pointer, one
//   value raced by every client (other devices, agent-driven tabs). Consulted
//   only by clients with no local history (fresh profile), where adopting a
//   wrong value is harmless.
//
// Only a client the user is actually looking at may write either. Restore and
// navigation funnel through the same actions, so an unfocused client
// (vite-reloaded background tab, agent/automation-driven tab) would otherwise
// echo whatever it restored; with N background tabs that outvotes the user's
// real position after every dev-server reload. Focus is not a perfect "real
// user" signal — an agent driving a frontmost Chrome window passes it — which
// is exactly why restore prefers the local field (the desktop app's Electron
// profile shares nothing with Chrome). The palette popup is its own
// always-focused window, so it is excluded explicitly — summoning it must not
// repoint the user's other clients at the pre-warmed blank session. On native
// (no `document`) the running app is by definition what the user is looking at.
function recordCurrentConversationPointer(
  draft: {
    clientState: { current_conversation_id?: string };
    lastFocusedConversationId?: string | null;
  },
  id: string | undefined,
) {
  if (typeof document !== "undefined") {
    if (typeof document.hasFocus === "function" && !document.hasFocus()) return;
    if (
      typeof window !== "undefined" &&
      window.location?.pathname?.startsWith("/palette")
    )
      return;
  }
  draft.clientState.current_conversation_id = id;
  draft.lastFocusedConversationId = id ?? null;
}

// The single "I am now viewing `id`" commit, shared by every navigation primitive
// (setCurrentSession / injectSession / navigateToSession). Records the view for
// the new-divider anchor, moves the current pointer, drops any dismissed-peek,
// mirrors the per-user pointer, and keeps the active inbox tab's param aligned.
// Callers still own declareViewNav() — the view-nav source differs per path.
// Put a session row in the store without moving the view. Never DOWNGRADE a
// cached row: callers build payloads from narrow projections (deep link,
// palette, a pane loading a teammate's session), so an existing row is the
// richer record — keep its values and let the payload only fill gaps. Writing
// the thin payload over a synced row is how a stashed/pinned session loses its
// triage stamps and flashes into the inbox as an active card at boot
// (ct-42666).
function seedSessionRow(draft: Draft, session: InboxSession): InboxSession {
  const existing = draft.sessions[session._id];
  const merged: InboxSession = { ...session };
  if (existing) {
    for (const k of Object.keys(existing) as (keyof InboxSession)[]) {
      if (existing[k] !== undefined) (merged as any)[k] = existing[k];
    }
  }
  draft.sessions[session._id] = merged;
  return merged;
}

function commitCurrentSession(draft: Draft, id: string) {
  recordSessionView(draft, id, draft.currentSessionId);
  draft.currentSessionId = id;
  draft.viewingDismissedId = null;
  recordCurrentConversationPointer(draft, id);
  syncActiveInboxTabPath(draft, id);
}

// The view-only peek at a hidden (stashed, dismissed) session, or null to end
// it. The tab path follows what is shown, as commitCurrentSession's does: a
// peek the path never named left a split's inbox pane on its old `?s=` (a fork
// chip's switch to a stashed branch snapped back to the origin, and stopped
// following the branch, once the pane lost focus).
function setDismissedView(draft: Draft, id: string | null) {
  // Peeking at a stashed/dismissed session is viewing it: record it like any
  // other entry so it reaches recents and Ctrl+Tab. What's being left is the
  // previous peek, else the current session.
  if (id && id !== draft.viewingDismissedId) {
    recordSessionView(
      draft,
      id,
      draft.viewingDismissedId ?? draft.currentSessionId,
    );
  }
  draft.viewingDismissedId = id;
  syncActiveInboxTabPath(draft, id ?? draft.currentSessionId);
}

// HIDDEN_OVERRIDE_SETTLE_MS lives in ./inboxOverlays (the `triage_gesture`
// overlay's bound) and is re-exported above.

function clearSessionSnoozeInDraft(draft: Draft, id: string) {
  for (const row of [draft.sessions[id], draft.conversations[id]]) {
    if (row?.inbox_snoozed_until) row.inbox_snoozed_until = null;
  }
}

function setSessionSnoozeInDraft(draft: Draft, id: string, until: number) {
  if (!Number.isFinite(until) || until <= 0)
    throw new Error("Invalid snooze time");
  const session = draft.sessions[id] ?? draft.conversations[id];
  if (
    !session ||
    session.inbox_killed_at ||
    !isConvexId(id) ||
    isForeignSession(
      session,
      draft.conversations[id],
      draft.currentUser?._id?.toString(),
    )
  )
    return false;
  for (const row of [draft.sessions[id], draft.conversations[id]]) {
    if (!row) continue;
    row.inbox_snoozed_until = until;
    row.inbox_stashed_at = null;
    row.inbox_dismissed_at = null;
    row.inbox_pinned_at = null;
    if ("is_pinned" in row) row.is_pinned = false;
  }
  return true;
}

// Shared body of stashSession/killSession: hide `id` (and its nested
// children) out of the active buckets, advancing the current selection past the
// removed set. Stash writes inbox_stashed_at; dismiss writes inbox_dismissed_at
// and clears any stash (the row MOVES to Dismissed — the buckets are exclusive).
//
// Returns the two resolved id sets so the calling action can announce them on
// the cross-window gesture bridge (gestureBridge.ts): `hidden` are the rows
// that got a hide timestamp, `forgotten` the rows deleted outright. Only this
// function knows the cascade (nested children) and which members turned out to
// be stubs/foreign, so returning them is the least invasive way to surface it —
// the action body must NOT return them onward, since an action()'s return value
// becomes its server dispatch payload.
//
// `now` is the gesture's timestamp. Bulk kill passes ONE for the whole sweep so
// every row it stamps carries the same value its single broadcast does — a
// per-row Date.now() drifts across a long sweep, and a receiver's field lock
// holding a value the server never echoes back never retires.
//
// The team feed caches are keyed `<teamId>|<directoryFilter>` (TeamFeed in
// ActivityFeed.tsx), so one team owns every key under its prefix.
function teamFeedKeys(
  draft: { feedConversations: Record<string, any[]> },
  teamId: string,
): string[] {
  const prefix = `${teamId}|`;
  return Object.keys(draft.feedConversations ?? {}).filter((k) =>
    k.startsWith(prefix),
  );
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

// Merge one sync-log cargo patch into a held row. False when the row is not
// held (the caller refetches through byIds); true when it merged or an exclude
// blocks it.
function applyCargoIn(
  draft: Draft,
  { coll, id, fields, unset }: CargoItem,
): boolean {
  // Only the collection itself: the `conversations` meta twin is fed by the
  // per-view code with its own field shape (review) and never by the inbox
  // row shape a cargo patch carries.
  const collection = (draft as any)[coll] as Record<string, any> | undefined;
  const existing = collection?.[id];
  if (!existing) return false;
  // An exclude (kill/prune) blocks the whole row; the log's own lifecycle
  // lifts it (clearFeedExcludes) before an authorized upsert, never here.
  if (draft.pending[`${coll}:${id}`]?.type === "exclude") return true;
  // The collection's single-writer strip list (the sessions projection
  // stamps) applies to every channel, this one included (review).
  const strip = SYNC_REGISTRY[coll]?.stripFields;
  const stripSet = strip?.length ? new Set(strip) : null;
  // Partial-patch pending protection: locks for fields the patch omits are
  // untouched (a local clear is a lock with value undefined — applySyncRecord
  // would retire it against the omitted key); a named field's lock wins
  // until its value echoes (review blocker).
  const {
    fields: protectedFields,
    unset: keptUnset,
    pending,
  } = applySyncPatch(coll, id, fields, unset, draft.pending);
  draft.pending = pending as any;
  let changed = false;
  for (const [k, v] of Object.entries(protectedFields)) {
    if (stripSet?.has(k)) continue;
    if (!Object.is(existing[k], v)) {
      existing[k] = v;
      changed = true;
    }
  }
  for (const k of keptUnset) {
    if (stripSet?.has(k)) continue;
    if (coll === "sessions") {
      if (existing[k] !== null) {
        existing[k] = null;
        changed = true;
      }
    } else if (k in existing) {
      delete existing[k];
      changed = true;
    }
  }
  // The convergence compare's quiescence clock must see this apply like any
  // other row channel's (sync-convergence C6 gate 4).
  if (changed && SYNC_ACTIVITY_FIELDS.has(coll)) noteSyncApply();
  return true;
}

// Forget one team's feed cache: the rows, the paging state, and the covered
// watermark the absence catch-up stands on, so the next view refills from the
// server as a cold cache would.
function clearSyncMetaInDraft(
  draft: { syncMeta: Record<string, any> },
  key: string,
) {
  if (key.startsWith("synclog:"))
    throw new Error("Scope cursors use standalone records");
  delete draft.syncMeta[key];
}

function dropTeamFeedCacheIn(
  draft: {
    feedConversations: Record<string, any[]>;
    feedHasMore: Record<string, any>;
    feedCursors: Record<string, any>;
    syncMeta: Record<string, any>;
  },
  teamId: string,
): void {
  for (const key of teamFeedKeys(draft, teamId)) {
    delete draft.feedConversations[key];
    delete draft.feedHasMore[key];
    delete draft.feedCursors[key];
    clearSyncMetaInDraft(draft, feedCoverMetaKey(key));
  }
}

type HideResult = {
  hidden: string[];
  forgotten: string[];
  /** Per hidden id, the bridged fields the gesture wrote and their values. */
  writes: Record<
    string,
    Partial<Record<BridgedField, number | boolean | null>>
  >;
  ts: number;
};

// `stashHidden` is the stash's mode ("Stash and hide": survives trigger wakes).
// Every stash writes inbox_stash_hidden explicitly — true or null — so a
// re-stash never inherits the previous gesture's mode; a kill clears it with
// the stash stamp.
function hideSessionInDraft(
  draft: any,
  id: string,
  mode: "stash" | "kill",
  now: number = Date.now(),
  stashHidden = false,
  // A close: the cascade takes only the children the server's would
  // (shared cascadeTakesDownRow), so an already-closed or killed child is
  // neither re-stamped nor torn down again.
  close = false,
): HideResult {
  const field = mode === "kill" ? "inbox_dismissed_at" : "inbox_stashed_at";
  const stashHiddenValue = mode === "stash" && stashHidden ? true : null;
  const sessionValues = Object.values(draft.sessions) as InboxSession[];
  // The removed set must match what the card visually contains, so the sweep
  // uses the SAME nesting definition the renderer does (nestParentIdOf): Task
  // subagents (parent_conversation_id) AND agent-team teammates (spawned_by +
  // team). Sweeping only parent_conversation_id left a killed lead's teammates
  // behind as loose top-level needs-input cards — a teammate with an absent
  // lead deliberately floats first-class, so the categorizer can't hide it;
  // the cascade is the only place the group can be taken down together.
  const directIds = sessionValues
    .filter((s) => s._id !== id && nestParentIdOf(s) === id)
    .map((s) => s._id);
  const directSet = new Set(directIds);
  const groupIds =
    mode === "kill"
      ? [
          ...directIds,
          ...sessionValues
            .filter(
              (s) =>
                s._id !== id &&
                !directSet.has(s._id) &&
                directSet.has(nestParentIdOf(s) ?? ""),
            )
            .map((s) => s._id),
        ]
      : directIds;
  // A stash leaves nested children (isOrphanOrSubagent) unstamped: they file
  // with their parent at read time (placeInboxRows), so restoring the parent
  // brings them back with it. A kill still takes every child down.
  const childIds =
    mode === "stash"
      ? groupIds.filter((cid) => !isOrphanOrSubagent(draft.sessions[cid]))
      : close
        ? groupIds.filter((cid) =>
            cascadeTakesDownRow(draft.sessions[cid], field, {
              forceKill: true,
              close: true,
              queued: !!draft.sessions[cid]?.has_pending,
            }),
          )
        : groupIds;
  const allIds = [id, ...childIds];
  // The viewer. A session whose user_id isn't ours was injected into this cache
  // by viewing/searching a TEAMMATE's session — we can't durably hide it.
  const me = draft.currentUser?._id?.toString?.();
  const hidden: string[] = [];
  const forgotten: string[] = [];
  const writes: HideResult["writes"] = {};
  const newSessionId = sessionPastRemoved(draft, [id, ...groupIds]);
  for (const sid of allIds) {
    // A local-only stub (optimistic create that never landed server-side)
    // can't be hidden durably: the server never knew it, so the reconcile's
    // CLEAR pass would un-hide it on every crawl once the pending lock is
    // lost (it's clobbered wholesale by other windows sharing the IDB).
    // Hiding it honestly means deleting it — store + IDB (the auto-generated
    // exclude pending persists the row delete, as with kills).
    //
    // A TEAMMATE'S session is the same situation locally: the server's
    // applyPatches owner-gate (dispatch.ts) DROPS a hide patch on a conversation
    // we don't own, so its stamps never persist and the row is deleted here
    // instead (the exclude pending keeps this cache from re-adding it). The
    // durable half is server-side: the same dispatch (stashSession / killSession
    // / killSessions by action name) records the viewer's hide in inbox_hides,
    // and the team scan skips it, so the team board on every device drops the
    // row on its next push rather than feeding it back. `cast restore` (or the
    // restoreSession dispatch) deletes that record. Ownership MUST resolve
    // through isForeignSession: a thin injected row often carries no user_id at
    // all, and only conversations[sid].is_own knows whose it is.
    const ownerSess = draft.sessions[sid];
    const isForeign =
      !!ownerSess && isForeignSession(ownerSess, draft.conversations[sid], me);
    if (!isConvexId(sid) || isForeign) {
      delete draft.sessions[sid];
      delete draft.conversations[sid];
      dropCachedMessages(draft, sid);
      forgotten.push(sid);
      continue;
    }
    hidden.push(sid);
    const sess = draft.sessions[sid];
    const wasPinned = sess?.is_pinned;
    // The bridged fields this gesture writes on either twin, with their exact
    // values: a sibling locks these and nothing else (applyGestureInDraft), so
    // every lock it holds is one this write's acknowledgement retires.
    const wrote: Partial<Record<BridgedField, number | boolean | null>> = {
      [field]: now,
    };
    if (sess) {
      sess[field] = now;
      if (sess.inbox_snoozed_until) sess.inbox_snoozed_until = null;
      if (mode === "kill" && sess.inbox_stashed_at) {
        sess.inbox_stashed_at = null;
        wrote.inbox_stashed_at = null;
      }
      if (mode === "stash" || sess.inbox_stash_hidden) {
        sess.inbox_stash_hidden = stashHiddenValue;
        wrote.inbox_stash_hidden = stashHiddenValue;
      }
      if (wasPinned) {
        sess.is_pinned = false;
        sess.inbox_pinned_at = null;
        wrote.is_pinned = false;
        wrote.inbox_pinned_at = null;
      }
    }
    const conv = draft.conversations[sid];
    if (conv) {
      conv[field] = now;
      if (conv.inbox_snoozed_until) conv.inbox_snoozed_until = null;
      if (mode === "kill" && conv.inbox_stashed_at) {
        conv.inbox_stashed_at = null;
        wrote.inbox_stashed_at = null;
      }
      if (mode === "stash" || conv.inbox_stash_hidden) {
        conv.inbox_stash_hidden = stashHiddenValue;
        wrote.inbox_stash_hidden = stashHiddenValue;
      }
      if (wasPinned) {
        conv.inbox_pinned_at = null;
        wrote.inbox_pinned_at = null;
      }
    }
    // A kill has the server stamp inbox_killed_at again, so a lock still
    // holding a clear of it (an undone kill's, until its acknowledgement
    // retires it) now asserts the opposite of this write. It goes here: on a
    // follower the acknowledgement retires locks only after the page that
    // carries the new stamp has landed, and the lock would have held it off.
    if (mode === "kill") {
      for (const coll of ["sessions", "conversations"]) {
        const key = `${coll}:${sid}:inbox_killed_at`;
        const lock = draft.pending[key];
        if (lock?.type === "field" && lock.value == null)
          delete draft.pending[key];
      }
    }
    writes[sid] = wrote;
  }
  advanceSelection(draft, newSessionId);
  return { hidden, forgotten, writes, ts: now };
}

// The session to show once `removedIds` leave the list: the current one if it
// survives, else the next in the order the user is LOOKING at (active view
// mode, same as j/k), not the default grouped layout's order.
function sessionPastRemoved(draft: any, removedIds: string[]): string | null {
  if (!draft.currentSessionId || !removedIds.includes(draft.currentSessionId))
    return draft.currentSessionId;
  const next = nextSessionPastRemoved(
    computeVisualOrder(draft),
    draft.currentSessionId,
    new Set(removedIds),
  );
  return next?._id ?? null;
}

// Move the selection after a user removed rows (stash, kill, dismiss, delete):
// gesture-class navigation. The active inbox tab's `?s=` moves in lockstep, as
// commitCurrentSession does for normal navigation; otherwise the tab path stays
// on the removed session and the inbox's re-assert effect snaps the view back
// onto it the next time it runs (e.g. when the tab is re-activated).
function advanceSelection(draft: any, newSessionId: string | null) {
  declareViewNav("gesture");
  draft.currentSessionId = newSessionId;
  recordCurrentConversationPointer(draft, newSessionId ?? undefined);
  syncActiveInboxTabPath(draft, newSessionId);
}

// The focused session fell out of the list the panel renders — a filter changed
// under it, so nothing was hidden, the view simply stopped containing it. The
// highlight cannot stay on a row that isn't there, so it lands on the top of the
// new order: the row Ctrl+J would walk to first. An emptied order clears the
// pointer the same way a dismiss-and-advance with nothing left to advance to
// does. WHICH pointer is the rail's own three-way answer (sessionFocusKind) —
// the working pages highlight currentSessionId like the inbox, so treating them
// as "not the inbox" wrote the dead sidePanelSessionId and left the highlighted
// row stranded outside the list.
function evictFocusOutsideOrderInDraft(
  draft: Draft,
  focusKind: SessionFocusKind,
) {
  const usesPanel = focusKind === "panel";
  const focusedId = usesPanel
    ? draft.sidePanelSessionId
    : (draft.viewingDismissedId ?? draft.currentSessionId);
  if (!focusedId) return;
  const ordered = computeVisualOrder(draft);
  if (ordered.some((s) => s._id === focusedId)) return;
  const top = ordered[0]?._id ?? null;
  if (usesPanel) {
    draft.sidePanelSessionId = top;
    return;
  }
  declareViewNav("gesture");
  if (top) {
    commitCurrentSession(draft, top);
    return;
  }
  draft.currentSessionId = null;
  draft.viewingDismissedId = null;
  recordCurrentConversationPointer(draft, undefined);
  syncActiveInboxTabPath(draft, null);
}

// The surface on screen, as the store can see it: the active tab's path is what
// usePathname() reports inside the shell; outside tab routing (a detached
// window) it is the real location. Lets the chip setters evict focus without
// every caller threading a pathname through.
export function mountedPathname(draft: {
  activeTabId: string | null;
  tabs: Pick<AppTab, "id" | "path">[];
}): string | undefined {
  const tab = draft.activeTabId
    ? draft.tabs.find((t) => t.id === draft.activeTabId)
    : undefined;
  // Tab paths keep their query (/inbox?s=…); the surface helpers want the bare
  // pathname, as usePathname reports it.
  if (tab) return tab.path.split("?")[0];
  // React Native defines `window` but not `window.location` (same trap as
  // stampedTabPath): a bare typeof check passes and the property read throws,
  // which took down the mobile inbox on every label/project chip tap.
  return typeof window !== "undefined" ? window.location?.pathname : undefined;
}

// One chip filter changed: record it for Back, and if the focused session just
// left the rendered list, move focus the same way a layout switch does — the
// two are the same gesture at different sizes, so they must not disagree.
function commitChipFilterChange(draft: Draft, prev: InboxViewSnapshot) {
  const next = snapshotInboxViewFromDraft(draft);
  if (sameInboxView(prev, next)) return;
  pushInboxViewHistory(prev, next);
  evictFocusOutsideOrderInDraft(
    draft,
    sessionFocusKind(mountedPathname(draft), draft.currentConversation?.source),
  );
}

// Replace the label filter's head chip — the body behind setActiveBucketFilter,
// shared with toggleBucketFilterTerm's first-term branch (an action can't call
// a sibling action synchronously, so both route through this draft helper).
function setBucketFilterHeadInDraft(
  draft: Draft,
  bucketId: string | null,
  exclude?: boolean,
  extras?: BucketFilterTerm[],
) {
  const prev = snapshotInboxViewFromDraft(draft);
  draft.activeBucketFilter = bucketId;
  // A plain/alt click REPLACES the whole filter: shift-added terms drop. The
  // extras param exists for history restore, which re-applies a full list.
  draft.extraBucketFilters = bucketId && extras ? extras : [];
  // Mirror of setActiveProjectFilter: don't clobber a project exclusion.
  draft.chipFilterExclude = bucketId
    ? !!exclude
    : draft.activeProjectFilter
      ? draft.chipFilterExclude
      : false;
  if (bucketId) {
    draft.activeProjectFilter = null;
    draft.activeProjectPath = null;
    draft.extraProjectFilters = [];
    if (!exclude)
      recordVisitInDraft(draft, {
        kind: "view",
        key: `label:${bucketId}`,
        label: (draft.buckets as any)[bucketId]?.name,
      });
  }
  commitChipFilterChange(draft, prev);
}

// Replace the project filter's head chip — the body behind
// setActiveProjectFilter, shared with toggleProjectFilterTerm's first-term
// branch (same reason as setBucketFilterHeadInDraft).
function setProjectFilterHeadInDraft(
  draft: Draft,
  name: string | null,
  path?: string | null,
  exclude?: boolean,
  extras?: ProjectFilterTerm[],
) {
  const prev = snapshotInboxViewFromDraft(draft);
  draft.activeProjectFilter = name;
  draft.activeProjectPath = path ?? null;
  // A plain/alt click REPLACES the whole filter: shift-added terms drop. The
  // extras param exists for history restore, which re-applies a full list.
  draft.extraProjectFilters = name && extras ? extras : [];
  // The exclude flag belongs to whichever chip is active. Clearing THIS axis
  // only resets it when the other axis isn't holding a filter — otherwise a
  // stray setActiveProjectFilter(null) would flip a bucket EXCLUSION into a
  // bucket include ("hide L" → "only L") without a click.
  draft.chipFilterExclude = name
    ? !!exclude
    : draft.activeBucketFilter
      ? draft.chipFilterExclude
      : false;
  // The chip row is ONE filter: picking a project clears any bucket focus,
  // shift-added label terms included.
  if (name) {
    draft.activeBucketFilter = null;
    draft.extraBucketFilters = [];
    // An exclusion isn't a "view" you revisit — only include mode records.
    if (!exclude) {
      const roster = draft.machineRoster as unknown as Array<
        DeviceNameSource & { device_id: string }
      >;
      const label = projectAxisLabel(name, draft.projects, (id) =>
        roster.find((d) => d.device_id === id),
      );
      recordVisitInDraft(draft, {
        kind: "view",
        key: `project:${name}`,
        label,
        path: path ?? undefined,
      });
    }
  }
  commitChipFilterChange(draft, prev);
}

// The signed-in user, as the gesture bridge stamps it on outbound messages and
// matches it on inbound ones. The undo binding (mutativeMiddleware afterReplay)
// stamps it on the reverted values it broadcasts (an un-announced undo leaves a
// sibling holding the pre-undo row — see gestureBridge.ts).
export function bridgeUserId(state: any): string | null {
  return myUserId(state);
}

/** The signed-in user's id as a string, or null while signed out: the one
 *  way a surface asks "is this me?". A scalar, so a component subscribed
 *  through useMyUserId re-renders only when the person changes. */
export function myUserId(state: any): string | null {
  return state.currentUser?._id?.toString?.() ?? null;
}

export const useMyUserId = (): string | null => useInboxStore(myUserId);

// The bridged subset of a generic field patch, or null if it touches none of
// them. Values pass through verbatim so the receiver's planted locks hold
// exactly what the sender dispatched (see applyGestureInDraft's `write`).
function pickBridgedFields(
  fields: Record<string, any>,
): Partial<Record<BridgedField, number | boolean | null>> | null {
  let out: Partial<Record<BridgedField, number | boolean | null>> | null = null;
  for (const field of BRIDGED_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(fields, field)) continue;
    const value = fields[field];
    if (
      value !== null &&
      typeof value !== "number" &&
      typeof value !== "boolean"
    )
      continue;
    out ??= {};
    out[field] = value;
  }
  return out;
}

// Sender half for the hide gestures. Called from inside the action body (the
// mutative recipe), alongside soundDismiss/soundKill — the local mutation is
// already fully computed on the draft at this point and lands synchronously
// when the middleware commits it, so a sibling can never observe the broadcast
// "before" this window's own state change.
// Stamp the sync-log positions a dispatch landed at onto the pending entries
// that dispatch created. Keys derive from the dispatched (table-grouped)
// patches through the registry's table→storeKey mapping — the same rows the
// engine's auto-pending derived its entries from. Guard: only entries whose
// `ts` predates the dispatch send get the ack; a newer local write replaced
// the entry object (auto-pending makes fresh objects), so an older write's
// ack can never retire it. If the scope cursor already passed the position,
// retire immediately (the ack raced the applier). Returns whether the ack was
// well-formed (the caller announces it to sibling windows only then).
// Enriched twins a triage gesture writes beside the raw field it dispatches
// (hideSessionInDraft, pinSession): the twin's lock belongs to the same
// transition and retires with the raw field's acknowledgement — it is never a
// dispatched field itself, and a row that leaves the live window (a kill)
// never echoes it.
const ACK_DERIVED_TWINS: Record<string, string> = CONVERSATION_FIELD_TWINS;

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

function stampSyncAckInDraft(
  draft: any,
  patches: any,
  ack: Array<{ scope_key: string; position: number }>,
  sentAt: number,
  lockIds?: ReadonlySet<string> | readonly string[],
): boolean {
  const ids = lockIds ? new Set(lockIds) : undefined;
  if (
    !patches ||
    typeof patches !== "object" ||
    !Array.isArray(ack) ||
    ack.length === 0
  )
    return false;
  const compact = ack.map((a) => ({ s: a.scope_key, p: a.position }));
  const stamp = (key: string) => {
    const entry = draft.pending[key] as any;
    if (!entry) return;
    if (
      compact.some(
        (a) => (draft.scopeRecords.cursors[a.s]?.position ?? 0) >= a.p,
      )
    ) {
      retireAckedLockInDraft(draft, key);
    } else {
      entry.ack = compact;
    }
  };
  for (const [table, byId] of Object.entries(patches)) {
    const storeKeys = TABLE_TO_STORE_KEYS[table];
    if (!storeKeys || !byId || typeof byId !== "object") continue;
    for (const [docId, fields] of Object.entries(byId as Record<string, any>)) {
      if (docId === "_" || !fields || typeof fields !== "object") continue;
      for (const storeKey of storeKeys) {
        for (const [field, sentValue] of Object.entries(
          fields as Record<string, any>,
        )) {
          const key = `${storeKey}:${docId}:${field}`;
          const entry = draft.pending[key] as any;
          if (!entry) continue;
          // Guard by VALUE, not send-time ordering: an outbox redrive or
          // retry invokes the binding long after the write was drafted, so a
          // time guard lets an old write's ack stamp (and retire) the entry
          // protecting a NEWER local write. The entry corresponds to THIS
          // dispatch iff it still protects the dispatched value; if a newer
          // write changed it, values differ and we skip — value-echo
          // retirement owns that entry. Objects compare by JSON because both
          // sides may have crossed an IDB structured-clone boundary.
          // A lock that carries its id answers to its own send only: a value
          // match alone also takes in a newer write of the same value (true,
          // false, true: the first send's ack would retire the third's lock
          // while it is still in flight, and the third then lands over the
          // user's next write).
          if (ids && entry.lock !== undefined) {
            if (!ids.has(entry.lock)) continue;
          } else {
            const v = entry.value;
            const same =
              v === sentValue ||
              (v !== null &&
                sentValue !== null &&
                typeof v === "object" &&
                typeof sentValue === "object" &&
                JSON.stringify(v) === JSON.stringify(sentValue));
            if (!same || (entry.ts ?? 0) > sentAt) continue;
          }
          stamp(key);
          const twin =
            storeKey === "sessions" ? ACK_DERIVED_TWINS[field] : undefined;
          if (twin) stamp(`${storeKey}:${docId}:${twin}`);
        }
      }
    }
  }
  return true;
}

/** Writes a character onto both row shapes a session has in the store
 *  (docs/architecture/session-characters.md S2). A key absent from `next` is
 *  left alone; an explicit null clears it, which the dispatch rail sends as a
 *  field removal so the id's hash default returns. */
function writeCharacterInDraft(
  draft: Draft,
  id: string,
  next: { avatar?: string | null; name?: string | null },
) {
  for (const row of [draft.sessions[id], draft.conversations[id]] as Array<
    Record<string, unknown> | undefined
  >) {
    if (!row) continue;
    if (next.avatar !== undefined) row.character_avatar = next.avatar;
    if (next.name !== undefined) row.character_name = next.name;
  }
}

// Shared body of closeSession/closeSessions: a session in flight (shared
// closeInFlightReason) is set aside like a stash and keeps running; every
// other one is hidden like a kill, with inbox_closed_at written equal to its
// dismissed stamp, which is what makes it a close on any rail (dispatch.ts):
// the agent stops but keeps its triggers and queue, and a role's own session
// closes without the retire question. The ids set aside are the action's
// result, which the server side effect reads for a teammate's row it can only
// hide for this viewer.
function closeInDraft(draft: any, ids: string[]): { aside: string[] } {
  const now = Date.now();
  // A lead any member of whose nested group is in flight is set aside whole: a
  // close of it would take the group down with it (hideSessionInDraft and the
  // server's cascade), killing that member's turn or wake.
  const rows = Object.values(draft.sessions) as InboxSession[];
  const aside = ids.filter((id) => {
    const row = draft.sessions[id] ?? draft.conversations[id];
    return (
      !!row &&
      closeSetsAside(
        closeFactsOf(
          row,
          0,
          now,
          convHasPendingSend(draft.pendingMessages?.[id], now),
          nestedInFlightOf(rows, id, now),
        ),
      )
    );
  });
  const merge = (mode: "stash" | "kill", list: string[]) => {
    const merged: HideResult = {
      hidden: [],
      forgotten: [],
      writes: {},
      ts: now,
    };
    for (const id of list) {
      const r = hideSessionInDraft(
        draft,
        id,
        mode,
        now,
        false,
        mode === "kill",
      );
      merged.hidden.push(...r.hidden);
      merged.forgotten.push(...r.forgotten);
      Object.assign(merged.writes, r.writes);
      if (mode === "kill") {
        for (const sid of r.hidden) {
          if (draft.sessions[sid]) draft.sessions[sid].inbox_closed_at = now;
          if (draft.conversations[sid])
            draft.conversations[sid].inbox_closed_at = now;
          // Sibling windows see a close as a close (gestureBridge BRIDGED_FIELDS).
          if (r.writes[sid]) r.writes[sid].inbox_closed_at = now;
        }
      }
    }
    announceHide(draft, mode, merged);
  };
  if (aside.length < ids.length) soundKill();
  else soundDismiss();
  merge("stash", aside);
  merge(
    "kill",
    ids.filter((id) => !aside.includes(id)),
  );
  return { aside };
}

function announceHide(
  draft: any,
  mode: "stash" | "kill",
  result: HideResult,
  stashHidden = false,
) {
  if (result.hidden.length === 0 && result.forgotten.length === 0) return;
  broadcastGesture(
    {
      kind: "hide",
      mode,
      ...(stashHidden ? { hidden: true } : {}),
      ids: result.hidden,
      ...(result.forgotten.length ? { forget: result.forgotten } : {}),
      writes: result.writes,
      ts: result.ts,
    },
    bridgeUserId(draft),
  );
}

// Receiver half of the cross-window gesture bridge (see gestureBridge.ts for
// the clobber mechanism this defends against). Applies a SIBLING window's
// gesture to this window's in-memory rows, so this window's next whole-row IDB
// put carries the gesture instead of writing the pre-gesture row back over it.
//
// Deliberately narrow — fields and row removal only. It never touches
// currentSessionId, the tab path, or any navigation state: the user is looking
// at THIS window, and a dismiss they made in another one must not move their
// view here. It runs under sync(), so it neither dispatches nor enqueues an
// outbox entry; the acting window owns the single server write.
//
// Every write is timestamp-guarded so a late, duplicated, or reordered message
// can never regress newer local state. An absent visible value counts as 0, but
// a pending field lock still carries the timestamp of a newer restore/unpin.
function applyGestureInDraft(draft: any, msg: GestureMessage) {
  if (msg.kind === "revoke") {
    revokeCachedAccess(draft, dropRowFieldLocks, msg.ids, msg.ts, msg.scope);
    return;
  }
  // Follow state is ephemeral window state, routed to setFollowLeader by the
  // bridge receiver (src/providers.tsx); it never touches a row.
  if (msg.kind === "follow") return;
  const notNewer = (
    coll: "sessions" | "conversations",
    id: string,
    field: string,
    current: unknown,
    ts: number,
  ) => {
    const currentTs = typeof current === "number" ? current : 0;
    return (
      Math.max(currentTs, fieldLockTs(draft, `${coll}:${id}:${field}`)) <= ts
    );
  };
  // A bridged gesture changes the session row and its conversation twin as one
  // transition. Accept only when every extant twin agrees it is not older; a
  // per-twin decision can otherwise leave one row moved and the other behind.
  const transitionNotNewer = (id: string, fields: string[], ts: number) =>
    (["sessions", "conversations"] as const).every((coll) => {
      const row = draft[coll][id];
      return (
        !row ||
        fields.every((field) => notNewer(coll, id, field, row[field], ts))
      );
    });

  // Write a field AND plant the pending field lock the sender's action() gets
  // for free from generateAutoPending (mutativeMiddleware). The lock is not
  // bookkeeping — it is the only thing that makes the bridged value survive:
  //   • applySyncTable's applyFieldOverrides re-asserts it over an incoming
  //     server row (delta mode replaces the row wholesale), and
  //   • applyHiddenReconcileInDraft's SET/CLEAR passes skip a locked row
  //     (lockedLocal).
  // Without it, a sessions crawl already in flight in THIS window — a wake
  // reconcile pages for seconds — lands the pre-gesture server row, the bridged
  // hide silently vanishes, and this window's next whole-row put writes the
  // un-hidden row over the acting window's in shared IDB. That is precisely the
  // bug the bridge exists to prevent, so an unlocked apply is worse than none.
  //
  // This does NOT breach the receiver's no-server-write contract: {type:"field"}
  // pendings are consumed only by the local sync appliers (applySyncTable,
  // applySyncRecord, applyHiddenReconcileInDraft). They are never dispatched and
  // never enqueued — only action()/asyncAction() reach the outbox.
  //
  // The planted value must equal the transition's post-state, because the lock
  // retires only when the server echo matches it (applyFieldOverrides).
  const write = (
    coll: "sessions" | "conversations",
    id: string,
    field: string,
    value: any,
  ) => {
    const row = draft[coll][id];
    if (!row) return;
    if (row[field] !== value) row[field] = value;
    draft.pending[`${coll}:${id}:${field}`] = {
      type: "field",
      value,
      ts: msg.ts,
    };
  };

  // An accepted gesture is one causal transition, even if every visible value
  // already matches.  Record fresh locks for all of its constrained fields
  // before returning to a branch-specific effect.  Otherwise an undo pin that
  // restores the old pinnedAt payload, for example, leaves an old visible stamp
  // and lets a delayed hide incorrectly win.
  const acceptTransition = (
    id: string,
    constrained: string[],
    changes: {
      shared?: Record<string, any>;
      sessions?: Record<string, any>;
      conversations?: Record<string, any>;
    },
    // exact: the message names every field the sender wrote, so the receiver
    // locks exactly those (the sender's own lock set, each retired by the
    // write's bridged acknowledgement) and plants no barrier locks.
    opts: { exact?: boolean } = {},
  ) => {
    if (!transitionNotNewer(id, constrained, msg.ts)) return false;
    for (const coll of ["sessions", "conversations"] as const) {
      const row = draft[coll][id];
      if (!row) continue;
      const next = {
        ...changes.shared,
        ...(changes[coll] ?? {}),
      };
      // A coupled field the message does not visibly change still takes part
      // in its ordering barrier. Lock its retained value at this transition's
      // timestamp so a delayed coupled gesture cannot cross the barrier. A
      // field nothing dispatched is never acknowledged, so on a row that never
      // echoes again (a kill) such a lock outlives its settle window: an exact
      // message skips it.
      if (!opts.exact)
        for (const field of constrained) {
          if (!Object.prototype.hasOwnProperty.call(next, field))
            next[field] = row[field];
        }
      for (const [field, value] of Object.entries(next))
        write(coll, id, field, value);
    }
    return true;
  };

  const forget = (
    ids: string[],
    ts: number,
    scope: "session-row" | "all" = "all",
  ) => {
    for (const fid of ids) {
      // Mirror ALL of pruneGhostSessions' IN-USE guards, not just the first.
      // (Its skip for a row this window doesn't hold does NOT carry over: there
      // the absence means no evidence, here the sender is the evidence, and the
      // exclude is what stops an in-flight crawl re-adding what it just deleted.)
      // Declining only ever makes the receiver more conservative — the sender
      // still owns its own durable delete — while deleting here would destroy
      // state this window knows about and the sender did not:
      //   • currentSessionId: the conversation view would blank out mid-read.
      //   • pendingMessages: unsent user TEXT queued in this window.
      //   • pendingSessionCreates: a create still in flight, about to rekey.
      if (draft.currentSessionId === fid) continue;
      if (draft.pendingMessages[fid]?.length) continue;
      if (fid in draft.pendingSessionCreates) continue;
      delete draft.sessions[fid];
      dropRowFieldLocks(
        draft,
        fid,
        scope === "session-row" ? ["sessions"] : ["sessions", "conversations"],
      );
      // The exclude is what authorizes the durable IDB row delete — a bare
      // store-shrink is ignored by the collection diff (same reason
      // pruneGhostSessions plants them) — and it also stops a delta crawl from
      // re-adding the row this window was just told is gone.
      draft.pending[`sessions:${fid}`] = { type: "exclude", ts };
      // markKilling drops the inbox CARD but keeps the conversation cached (the
      // server still has it, marked completed). Mirroring that exactly matters:
      // an exclude planted here for a conversation that still exists would
      // blind this window to it on every later crawl.
      if (scope === "session-row") continue;
      delete draft.conversations[fid];
      dropCachedMessages(draft, fid);
      delete draft.pendingMessages[fid];
      draft.pending[`conversations:${fid}`] = { type: "exclude", ts };
    }
  };

  if (msg.kind === "forget") {
    forget(msg.ids, msg.ts, msg.scope ?? "all");
    return;
  }

  if (msg.kind === "unforget") {
    // An undo put back rows a forget dropped. Lift the exclude the forget
    // planted (a newer one, from a hide this window saw after the undo,
    // stands), put the row back, and hold it under the include lock the
    // acting window holds, until the server lists it.
    // The forget excluded the conversations twin even when the acting window
    // held no conversations row to send back, so a sessions row lifts that
    // exclude too (as clearFeedExcludes does), and the meta feeder refills it.
    for (const entry of msg.rows) {
      for (const coll of ["sessions", "conversations"] as const) {
        const row = entry[coll];
        const key = `${coll}:${entry.id}`;
        const lock = draft.pending[key];
        if (lock?.type === "exclude" && (lock.ts ?? 0) > msg.ts) continue;
        if (!row) {
          if (
            coll === "conversations" &&
            entry.sessions &&
            lock?.type === "exclude"
          )
            delete draft.pending[key];
          continue;
        }
        if (!draft[coll][entry.id]) draft[coll][entry.id] = row;
        draft.pending[key] = { type: "include", ts: msg.ts };
      }
    }
    return;
  }

  if (msg.kind === "hide") {
    // A mixed cascade (real rows flagged, stubs/foreign rows deleted) rides
    // ONE message, so the deletions are applied here rather than as a separate
    // forget broadcast — see gestureBridge.ts.
    if (msg.forget?.length) forget(msg.forget, msg.ts);
    const field =
      msg.mode === "kill" ? "inbox_dismissed_at" : "inbox_stashed_at";
    const constrained = [
      "inbox_dismissed_at",
      "inbox_stashed_at",
      "inbox_stash_hidden",
      "inbox_closed_at",
      "inbox_pinned_at",
    ];
    for (const sid of msg.ids) {
      const wrote = msg.writes?.[sid];
      if (wrote) {
        const { is_pinned, ...shared } = wrote;
        acceptTransition(
          sid,
          constrained,
          {
            shared,
            ...(is_pinned !== undefined ? { sessions: { is_pinned } } : {}),
          },
          { exact: true },
        );
        continue;
      }
      // An older bundle's message names no writes: the full transition.
      if (
        !acceptTransition(sid, constrained, {
          shared: {
            [field]: msg.ts,
            ...(msg.mode === "kill" ? { inbox_stashed_at: null } : {}),
            // The stash mode rides with the stamp (hideSessionInDraft): a kill
            // clears it, a stash sets it to exactly what the sender chose.
            inbox_stash_hidden:
              msg.mode === "stash" && msg.hidden ? true : null,
            inbox_pinned_at: null,
          },
          // Both hide modes move the row out of Pinned. Mirrors
          // hideSessionInDraft, which clears a pre-existing pin for stash too.
          sessions: { is_pinned: false },
        })
      )
        continue;
    }
    return;
  }

  if (msg.kind === "restore") {
    // Un-hiding is un-hiding: all three flags clear, but only if this window's
    // value is no newer than the restore (a re-kill here must survive).
    // inbox_killed_at rides along for the same reason the sender clears it
    // (restoreSession): a command-killed row carries the marker alone, and a
    // sibling that cleared only the two hide stamps would go on hiding it.
    for (const sid of msg.ids) {
      // A no-op restore still carries a newer causal tombstone. Without these
      // locks, a delayed older kill sees visible nulls and re-applies.
      acceptTransition(
        sid,
        [
          "inbox_dismissed_at",
          "inbox_stashed_at",
          "inbox_stash_hidden",
          "inbox_killed_at",
        ],
        {
          shared: {
            inbox_dismissed_at: null,
            inbox_stashed_at: null,
            inbox_stash_hidden: null,
            inbox_killed_at: null,
          },
        },
      );
    }
    return;
  }

  if (msg.kind === "ack") {
    stampSyncAckInDraft(draft, msg.patches, msg.ack, msg.sentAt, msg.lockIds);
    return;
  }

  if (msg.kind === "fields") {
    // Verbatim mirror of a patchConversation gesture. patchConversation
    // Object.assigns the same fields onto BOTH twins, so both get them here.
    // A fields message is one causal transition: guard all touched hidden/pin
    // state before writing any subset, so a delayed partial patch cannot leave
    // conflicting bucket timestamps behind.
    const fields = Object.entries(msg.fields);
    const guardFields = [
      ...(fields.some(
        ([key]) => key === "inbox_dismissed_at" || key === "inbox_stashed_at",
      )
        ? ["inbox_dismissed_at", "inbox_stashed_at"]
        : []),
      ...(fields.some(
        ([key]) => key === "is_pinned" || key === "inbox_pinned_at",
      )
        ? ["inbox_pinned_at"]
        : []),
    ];
    // is_pinned lives on the sessions twin only (as in the pin branch below):
    // no conversation feed carries it, so a conversations copy would plant a
    // lock no echo ever retires.
    acceptTransition(
      msg.id,
      guardFields,
      {
        shared: Object.fromEntries(
          fields.filter(([key]) => key !== "is_pinned"),
        ),
        sessions: Object.fromEntries(
          fields.filter(([key]) => key === "is_pinned"),
        ),
      },
      { exact: msg.exact === true },
    );
    return;
  }

  // pin — `pinnedAt` is the sender's exact written value (see gestureBridge.ts:
  // undo restores the ORIGINAL pin time, so it cannot be re-derived from ts).
  // Repeated pin messages leave matching rows untouched; an unpin deliberately
  // plants a null tombstone even when the row already appears unpinned.
  // Touches pin state ONLY: pin is not an un-kill on the sender (pinSession),
  // so a sibling window must not become one either.
  acceptTransition(msg.id, ["inbox_pinned_at"], {
    shared: { inbox_pinned_at: msg.pinnedAt },
    sessions: { is_pinned: msg.pinned },
  });
}

// Whether a lock's value and a row value are the same write. Objects compare
// by JSON: both sides may have crossed a structured-clone boundary.
function sameLockValue(a: unknown, b: unknown): boolean {
  return (
    a === b ||
    (a !== null &&
      b !== null &&
      typeof a === "object" &&
      typeof b === "object" &&
      JSON.stringify(a) === JSON.stringify(b))
  );
}

// When this window last wrote a field it still holds a lock on (0 for none):
// the ordering clock every cross-window write of the field is judged by.
function fieldLockTs(draft: any, key: string): number {
  const pending = draft.pending[key];
  return pending?.type === "field" && typeof pending.ts === "number"
    ? pending.ts
    : 0;
}

// A field lock, carrying the acknowledgement it already holds when it is
// re-planted (stampSyncAckInDraft writes `ack` onto the entry).
function fieldLockEntry(
  value: unknown,
  ts: number,
  ack?: unknown,
): PendingEntry {
  return (
    ack ? { type: "field", value, ts, ack } : { type: "field", value, ts }
  ) as PendingEntry;
}

// A dropped row's field locks (`<coll>:<id>:<field>`) go with it: nothing
// will ever echo or acknowledge a row this window no longer holds. The row's
// exclude (`<coll>:<id>`) is not a field lock and is kept.
function dropRowFieldLocks(
  draft: any,
  id: string,
  colls: readonly ("sessions" | "conversations")[] = [
    "sessions",
    "conversations",
  ],
): void {
  const prefixes = colls.map((c) => `${c}:${id}:`);
  for (const key of Object.keys(draft.pending)) {
    if (prefixes.some((p) => key.startsWith(p))) delete draft.pending[key];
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

function applyIncomingSyncRows(
  this: Draft,
  field: string,
  incoming: any,
  opts?: SyncOpts,
  useDraftPending = false,
) {
  if (!incoming && incoming !== 0) return;
  const config = SYNC_REGISTRY[field]
    ? { ...SYNC_REGISTRY[field], ...opts }
    : opts || {};
  const kind = config.kind ?? "collection";
  const base = (isDraft(this) ? original(this) : this) as any;

  // A local-first list or singleton holds what an action locked over the push
  // (applyShapeLocks); a retired lock leaves the pending map.
  const holdLocks = (value: any, shape: "list" | "singleton") => {
    const out = applyShapeLocks(
      field,
      shape,
      value,
      base.pending ?? {},
      base[field],
      { rowKey: config.rowKey, altKey: config.altKey },
    );
    if (out.pending !== base.pending) (this as any).pending = out.pending;
    return out.value;
  };

  if (kind === "scalar" || kind === "list") {
    if (config.normalize) incoming = config.normalize(incoming, this);
    if (kind === "list") incoming = holdLocks(incoming, "list");
    // No-op re-pushes are common — a list-kind subscription re-emits on any
    // read-set change (teamMembers was measured re-pushing ~every 2s on
    // presence heartbeats) — and a wholesale assign registers as a change:
    // every subscriber wakes and the persistence layer re-puts the whole meta
    // blob to IDB. Bail when the payload is value-identical. Skipped when a
    // transform/extra is registered (bookmarks reconciles local pending state
    // even against an identical payload). These lists are small rosters, so
    // the JSON compare is far cheaper than the wake + IDB put it avoids.
    if (!config.transform && !config.extra) {
      const current = base[field];
      if (Object.is(current, incoming)) return;
      if (
        kind === "list" &&
        Array.isArray(current) &&
        Array.isArray(incoming) &&
        JSON.stringify(current) === JSON.stringify(incoming)
      )
        return;
    }
    (this as any)[field] = incoming;
    if (config.transform) config.transform(this, incoming, incoming, false);
    if (config.extra) Object.assign(this, config.extra);
    return;
  }

  if (kind === "singleton") {
    if (config.normalize) incoming = config.normalize(incoming, this);
    // Before the no-op bail, so an echo retires its lock even when the push
    // changes nothing on screen.
    incoming = holdLocks(incoming, "singleton");
    const local = (this as any)[field];
    const comparable = base[field];
    const initKey = `${field}Initialized`;
    const initialized = (this as any)[initKey] ?? false;
    // Same no-op bail as list-kind above: currentUser re-pushes on every
    // users-doc heartbeat (last_seen), and each accepted push is a new object
    // identity that wakes every subscriber. `local &&` keeps the first real
    // write landing (and setting the init flag below) unconditionally.
    if (
      !config.transform &&
      !config.merge &&
      !config.extra &&
      comparable &&
      incoming &&
      JSON.stringify(comparable) === JSON.stringify(incoming)
    ) {
      return;
    }
    const result = config.merge
      ? applyMerge(
          isDraft(local) ? current(local) : local,
          incoming,
          config.merge,
          initialized,
        )
      : incoming;
    (this as any)[field] = result;
    if (config.transform)
      config.transform(this, (this as any)[field], incoming, initialized);
    if (initKey in this) (this as any)[initKey] = true;
    if (config.extra) Object.assign(this, config.extra);
    return;
  }

  // collection
  // A non-array here is a broken contract, not data: a field renamed out of
  // the registry while a stale feeder still pushes its old scalar (an HMR
  // batch re-ran the old useChatSync against the new registry and sent
  // `chatThreadUnread: 0` down this path), or a server shape change inside
  // a deploy window. Drop the push and keep the cached rows — throwing here
  // unmounted the whole DashboardSyncEffects boundary, which stops EVERY
  // feeder, not just the bad one.
  if (!Array.isArray(incoming)) {
    if (process.env.NODE_ENV !== "production") {
      console.error(
        `[sync] ${field}: collection push is not an array (${typeof incoming}); dropped`,
      );
    }
    return;
  }
  // Read the previous collection and pending map from the BASE state, not
  // through the draft: applySyncTable walks every row of prev, and each read
  // through the mutative proxy allocates a child draft (a 14k-row docs
  // collection × every crawl page made this the top idle cost). The
  // decision is made on plain objects; only the final assignment touches the
  // draft.
  const prevCollection = base[field] || {};
  if (config.normalize) incoming = config.normalize(incoming, base);
  // Single-writer enforcement (sync-convergence C1): stamp fields never land
  // on a row, whichever channel delivered it. Copy-on-write per row so an
  // untouched payload keeps its identities.
  if (config.stripFields?.length) {
    incoming = (incoming as any[]).map((r: any) => {
      let out = r;
      for (const f of config.stripFields!) {
        if (out[f] !== undefined) {
          if (out === r) out = { ...r };
          delete out[f];
        }
      }
      return out;
    });
  }
  let { table, pending } = applySyncTable(
    field,
    incoming,
    useDraftPending
      ? isDraft(this.pending)
        ? current(this.pending)
        : this.pending
      : base.pending,
    prevCollection,
    config.isDelta ||
      config.ignoreFields ||
      config.deepFields ||
      config.preserveFields ||
      config.pruneAbsentScope
      ? {
          isDelta: config.isDelta,
          ignoreFields: config.ignoreFields,
          deepFields: config.deepFields as string[] | undefined,
          preserveFields: config.preserveFields,
          pruneAbsentScope: config.pruneAbsentScope,
        }
      : undefined,
  );

  if (config.altKey) {
    // applySyncTable hands back the BASE table/pending objects when a push
    // changed nothing. The rekey below mutates in place, so copy on first
    // write — never touch base state, and keep the untouched identity (no
    // subscriber wake) when no stub matched.
    const mutTable = () => {
      if (table === prevCollection) table = { ...table };
      return table;
    };
    const mutPending = () => {
      if (pending === base.pending) pending = { ...pending };
      return pending;
    };
    const incomingByAlt = new Map(
      (incoming as any[]).map((r: any) => [r[config.altKey!], r]),
    );
    for (const oldId in prevCollection) {
      if (isConvexId(oldId)) continue;
      const old = prevCollection[oldId];
      const match = incomingByAlt.get((old as any)[config.altKey!] || oldId);
      if (match) {
        const launchReconfigure =
          field === "sessions" ? pendingLaunchReconfigure(old) : null;
        rekeyId(this, oldId, match._id);
        rekeyPending(mutPending(), oldId, match._id);
        if (oldId !== match._id && table[oldId]) {
          mutTable();
          if (!table[match._id]) {
            table[match._id] = { ...(table[oldId] as any), _id: match._id };
          } else if (config.preserveFields) {
            // applySyncTable can only preserve an overlay field when prev and
            // incoming share an id. An alt-key match is the stub→real case:
            // carry those same local-only fields across before discarding the
            // old row, or a reload-time rekey drops durable post-create intent.
            for (const field of config.preserveFields) {
              if (
                (table[match._id] as any)[field] == null &&
                (table[oldId] as any)[field] != null
              ) {
                table[match._id] = {
                  ...(table[match._id] as any),
                  [field]: (table[oldId] as any)[field],
                };
              }
            }
          }
          delete table[oldId];
        }
        // Reapply field overrides that applySyncTable missed (it ran
        // before the pending entries were rekeyed to the new ID).
        const fp = `${field}:${match._id}:`;
        for (const [key, entry] of Object.entries(pending)) {
          if (entry.type !== "field" || !key.startsWith(fp)) continue;
          if (table[match._id]) {
            mutTable()[match._id] = {
              ...(table[match._id] as any),
              [key.slice(fp.length)]: entry.value,
            };
          }
        }
        if (field === "sessions" && isConvexId(match._id)) {
          // sync() commits after this recipe returns. A timer makes the
          // continuation observe the rekeyed store and keeps dispatch out of
          // the incoming-data transaction itself.
          scheduleResolvedSessionContinuations(match._id, launchReconfigure);
        }
        if (field === "chatChannels" && isConvexId(match._id)) {
          scheduleResolvedChatChannelSends(match._id);
        }
        if (field === "buckets" && isConvexId(match._id)) {
          setTimeout(
            () => useInboxStore.getState().resumePostCreateSessionIntents(),
            0,
          );
        }
      } else if (!table[oldId]) {
        mutTable()[oldId] = old as any;
      }
    }
  }

  if (config.keepSelected) {
    const selectedId = (this as any)[config.keepSelected];
    if (selectedId && !table[selectedId] && prevCollection[selectedId]) {
      // table !== prevCollection here (prev has the row, table doesn't).
      table[selectedId] = prevCollection[selectedId];
    }
  }

  // A non-delta push is the server's complete set. Record it BEFORE the no-op
  // bail (an empty or unchanged snapshot has still landed): the rows it
  // dropped may now leave disk too, and boot hydration must not merge cached
  // rows back under it. See durableDeletes / cacheFloorUnderSnapshot.
  if (!config.isDelta) {
    noteSnapshotSync(
      field,
      (incoming as any[]).map((r: any) => String(r._id)),
      table === prevCollection
        ? []
        : Object.keys(prevCollection).filter((id) => !table[id]),
    );
  }

  // No-op push: nothing to commit. Decided by ROW IDENTITY — applySyncTable
  // hands back the previous row object whenever nothing it compares changed
  // — never by `updated_at` alone: a table whose rows carry no updated_at
  // (agent_tasks) made every push after the first look identical
  // (undefined === undefined) and silently dropped real changes. And the
  // pending map must land even when the rows didn't: an echo that CLEARS a
  // local-first field protection changes pending, not the table.
  if (
    !config.altKey &&
    !config.extra &&
    !config.transform &&
    base.pending === pending
  ) {
    if (table === prevCollection) return;
    if (prevCollection) {
      const newKeys = Object.keys(table);
      if (
        newKeys.length === Object.keys(prevCollection).length &&
        newKeys.every((k) => prevCollection[k] === table[k])
      ) {
        return;
      }
    }
  }

  // Quiescence clock for the digest compare (sync-convergence C6): a row
  // channel COMMITTED a change, so the replica is mid catch-up until it
  // settles. Stamped here, past the no-op bail above, because a busy account
  // re-pushes the sessions channel every few seconds (liveness heartbeats
  // re-emit the live window; facts are stripped from this channel, so those
  // pushes are value-identical) and a value-identical push is not catch-up
  // — stamping it kept the compare gated on not_quiescent forever. Decided
  // by IDENTITY, like the no-op bail: applySyncTable hands back the previous
  // table and pending objects when nothing it compares changed (the sessions
  // channel registers a transform, so it never reaches that bail).
  if (
    SYNC_ACTIVITY_FIELDS.has(field) &&
    (base[field] !== table || base.pending !== (pending as any))
  )
    noteSyncApply();
  // applySyncTable returns the PREVIOUS table/pending objects untouched when
  // a push changed nothing (whole-collection identity reuse) — skip the draft
  // writes so a no-op sync produces no commit at all.
  if (base[field] !== table) (this as any)[field] = Object.freeze(table);
  if (base.pending !== (pending as any)) this.pending = pending as any;
  if (field === "sessions")
    this.pending = applyHeldOverlayFacts(
      this.sessions as Record<string, unknown>,
      this.pending,
    );
  if (field === "bucketAssignments") {
    for (const row of Object.values(table) as BucketAssignmentItem[]) {
      if (!isConvexId(String(row._id))) continue;
      const clear = (session: any) => {
        // A real assignment row (including an explicit unfile tombstone or a
        // different bucket selected later) supersedes the one-shot marker.
        if (session?._postCreateBucketId) {
          delete session._postCreateBucketId;
        }
      };
      clear(this.sessions[row.conversation_id]);
      clear(this.conversations[row.conversation_id]);
    }
  }
  if (config.transform)
    config.transform(this, table, incoming, false, prevCollection);
  if (config.extra) Object.assign(this, config.extra);
}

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
  showMySessions: false,
  setShowMySessions: (show: boolean) =>
    set({ showMySessions: show, ...(show ? { showFavorites: false } : {}) }),
  showFavorites: false,
  setShowFavorites: (show: boolean) =>
    set({ showFavorites: show, ...(show ? { showMySessions: false } : {}) }),
  liveInboxIds: new Set<string>(),
  teamInboxIds: new Set<string>(),
  liveInboxIdList: [],
  teamInboxIdSnapshot: null,
  // Ephemeral by design: not registered for persistence, empty on every boot —
  // a cold replica has no stamps and the compare gates on that (C6).
  sessionsProjection: {},
  livenessHeldAt: null,
  livenessHoldSeq: 0,
  // Ephemeral transport state (per window, never persisted): raw set.
  holdLiveness: (at: number) => {
    const { livenessHeldAt, livenessHoldSeq } = get();
    set({
      livenessHeldAt:
        livenessHeldAt == null ? at : Math.min(livenessHeldAt, at),
      livenessHoldSeq: livenessHoldSeq + 1,
    });
  },
  releaseLiveness: (seq: number) => {
    const { livenessHeldAt, livenessHoldSeq } = get();
    if (livenessHeldAt == null || seq !== livenessHoldSeq) return;
    set({ livenessHeldAt: null });
    // Every placement memo keys on the coarse clock: re-place now, not at the next tick.
    tickCoarseClocks();
  },
  // The one applier for an overlay payload ({ liveness, projection }). sync():
  // fact merges persist through the registered sessions collection; the stamp
  // buffer itself is unregistered, so it never touches IDB.
  applyInboxLivenessPayload: sync(function (
    this: Draft,
    scopeKey: string,
    payload: any,
  ) {
    const liveness = payload?.liveness ?? payload;
    if (!liveness || typeof liveness !== "object") return;
    const stamps: Record<string, InboxProjectionStamp> = {};
    const held: Record<string, Record<string, unknown>> = {};
    const collection = this.sessions;
    // Plain views of the state as this action found it, for the unchanged-row
    // check: reading them creates no draft proxies.
    const baseSessions = isDraft(collection)
      ? (original(collection) ?? collection)
      : collection;
    const lockedIds = sessionIdsWithPending(
      isDraft(this.pending) ? original(this.pending) : this.pending,
    );
    for (const id in liveness) {
      const row = liveness[id];
      if (!row || typeof row !== "object") continue;
      // Split the payload row: stamps go to the buffer (member rows only — a
      // fact-only probed CHILD row carries no bucket key), facts merge onto
      // the session row field-by-field so unchanged rows keep identity.
      if (row.bucket !== undefined) {
        stamps[id] = {
          bucket: row.bucket,
          work_state: row.work_state,
          asking: !!row.asking,
          below_fold: !!row.below_fold,
          bucket_stale_at: row.bucket_stale_at ?? null,
          stale_bucket: row.stale_bucket ?? null,
        };
      }
      // Field-by-field merge over untyped bags: the payload row is unvalidated
      // wire data and the session row's fact fields are an open set.
      const base = baseSessions[id];
      if (
        base &&
        !lockedIds.has(id) &&
        overlayRowUnchanged(
          base as Record<string, unknown>,
          row as Record<string, unknown>,
        )
      )
        continue;
      const target = collection[id] as Record<string, unknown> | undefined;
      if (!target) {
        // An overlay never creates a row, it only annotates one — hold the
        // facts for the row's arrival instead of dropping them.
        held[id] = row as Record<string, unknown>;
        continue;
      }
      this.pending = mergeOverlayFacts(
        target,
        row as Record<string, unknown>,
        this.pending,
      );
    }
    holdOverlayFacts(scopeKey, held);
    const projection = payload?.projection;
    if (projection && typeof projection === "object") {
      expireOmittedInboxLeases(
        collection,
        baseSessions,
        liveness,
        projection,
        isForeignRow,
        workingSetRowOf,
      );
      this.sessionsProjection[scopeKey] = {
        v: typeof projection.v === "number" ? projection.v : 0,
        epoch: typeof projection.epoch === "number" ? projection.epoch : 0,
        receivedAtMono: monotonicNow(),
        tally: projection.tally,
        set_digest: projection.set_digest ?? null,
        truncated: Array.isArray(projection.truncated)
          ? projection.truncated
          : [],
        stamps,
      };
    }
  }),
  applyReplicatedProjection: sync(function (
    this: Draft,
    slots: Record<string, SessionsProjectionSlot>,
  ) {
    if (!slots || typeof slots !== "object") return;
    const receivedAtMono = monotonicNow();
    for (const scopeKey in slots) {
      const slot = slots[scopeKey];
      if (!slot || typeof slot !== "object") continue;
      this.sessionsProjection[scopeKey] = { ...slot, receivedAtMono };
    }
  }),
  applyReplicatedFields: sync(function (
    this: Draft,
    key: string,
    fields: Record<string, Record<string, unknown>>,
    ts: number = Date.now(),
    release?: Record<string, Record<string, unknown>>,
  ) {
    const rows = (this as any)[key] as Record<string, any> | undefined;
    if (!rows) return;
    for (const id in fields) {
      const row = rows[id];
      if (!row) continue;
      for (const [field, value] of Object.entries(fields[id])) {
        // A sibling's refused write, rolled back there: the server never took
        // `refused`, so no echo will retire the lock this window mirrored on
        // it. Release that lock and take the rolled-back value without a new
        // lock. A field holding anything else has moved on since; leave it.
        if (release?.[id] && field in release[id]) {
          const refused = release[id][field];
          const rk = `${key}:${id}:${field}`;
          const held = this.pending[rk] as any;
          const mirrored =
            held?.type === "field" && sameLockValue(held.value, refused);
          if (
            !mirrored &&
            (held?.type === "field" || !sameLockValue(row[field], refused))
          )
            continue;
          if (mirrored) delete this.pending[rk];
          if (value === undefined) delete row[field];
          else row[field] = value;
          continue;
        }
        // The same write can reach this window twice (the gesture bridge and
        // the follower's replicated mut), in either order with its server
        // acknowledgement. A row already holding the value with no lock on it
        // has had it acknowledged and echoed: a fresh lock there would wait
        // for an echo that already came. A lock already holding the value
        // keeps the acknowledgement the bridge stamped on it.
        //
        // A write older than this window's own lock on the field is stale: a
        // mut that waited in the channel while this window wrote the field
        // again would put back the value the newer write replaced, under a
        // lock the server, holding the newer write, never echoes.
        const k = `${key}:${id}:${field}`;
        const prev = this.pending[k] as any;
        const locked = prev?.type === "field";
        if (locked && fieldLockTs(this, k) > ts) continue;
        // The same write, or an older one, already landed here and was
        // acknowledged: the row holds the server's state since.
        if (!locked && (retiredAckTs.get(k) ?? -Infinity) >= ts) continue;
        // Only the server's kill transition writes inbox_killed_at, so the stamp
        // a row holds is the newest kill: a sibling's clear made before it (an
        // undone kill's mut, late behind a redo) is stale, and its lock would
        // wait for a null echo that kill never sends. A tie is dropped too:
        // skipping a mirror plants nothing, so the server's own row heals it,
        // where a stale clear held under a lock never would.
        if (
          field === "inbox_killed_at" &&
          value == null &&
          typeof row[field] === "number" &&
          row[field] >= ts
        )
          continue;
        if (!locked && value !== undefined && sameLockValue(row[field], value))
          continue;
        if (value === undefined) delete row[field];
        else row[field] = value;
        const ack =
          locked && prev.ack && sameLockValue(prev.value, value)
            ? prev.ack
            : undefined;
        this.pending[k] = fieldLockEntry(value, ts, ack);
      }
    }
  }),
  protectReplicatedWrite: sync(function (
    this: Draft,
    key: string,
    entries: Array<{
      id: string;
      field: string;
      value: unknown;
      ts?: number;
      ack?: unknown;
    }>,
  ) {
    const rows = (this as any)[key] as Record<string, any> | undefined;
    if (!rows) return;
    const now = Date.now();
    for (const { id, field, value, ts = now, ack } of entries) {
      const row = rows[id];
      if (!row) continue;
      // Lock only a value that landed: the merge may have kept a fresher
      // local value (an in-flight write of this window's own).
      if (!sameLockValue(row[field], value)) continue;
      // The lock is the one this window held, acknowledgement included: a
      // re-plant without it waits for an echo a killed row never sends.
      this.pending[`${key}:${id}:${field}`] = fieldLockEntry(value, ts, ack);
    }
  }),
  mintRelayGrant: relayGrantAction(
    () => useInboxStore.getState().currentUser?._id,
  ),
  ...createRelayInboxSlice(),
  ...createRelayViewerPresenceSlice(),
  relayTokenDeltas: {},
  ...createRelayTokenDeltasSlice(),
  // sync(): the id set is server truth (or its persisted snapshot) — persist to
  // IDB via patches, never dispatch. Both twins move together so the persisted
  // array can never drift from what the UI filtered against.
  // Row deletions arriving over cross-window replication. A local include
  // pending (an optimistic create this window still awaits an ack for) outranks
  // a peer's delete — the same rule applySyncTable applies to server payloads.
  _applyReplicatedRemovals: sync(function (
    this: Draft,
    key: string,
    ids: string[],
  ) {
    const table = (this as any)[key];
    if (!table) return;
    const removed: string[] = [];
    for (const id of ids) {
      if (this.pending[`${key}:${id}`]?.type === "include") continue;
      // The host evicted a detail row past its cap (evictDetailRows); this
      // window has it on screen, and its own reader is what keeps it there.
      if (isDetailPinned(key, id)) continue;
      // Nor a thread holding a comment written here that the server has not
      // echoed yet: an optimistic comment has no pending entry of its own, the
      // thread may be closed (so nothing pins it), and a later list push only
      // refreshes threads the store still holds, so the comment would vanish
      // from this window until the thread is read again.
      if (holdsUnsentComment(table[id])) continue;
      if (table[id] !== undefined) {
        delete table[id];
        removed.push(id);
      }
    }
    if (removed.length > 0) dropDetailsOfRemovedParents(this, key, removed);
  }),

  setLiveInboxIds: sync(function (this: Draft, ids: string[]) {
    this.liveInboxIds = new Set(ids);
    this.liveInboxIdList = ids;
  }),
  // Team-mode twin of setLiveInboxIds. The snapshot is keyed by team id so a
  // boot into a DIFFERENT active team can never seed another team's stale
  // board (seedTeamInboxIdsFromCache checks the key). sync() for the same
  // reason as above: raw setState would bypass the patch-driven IDB
  // write-through, leaving the snapshot forever stale.
  setTeamInboxIds: sync(function (
    this: Draft,
    ids: string[],
    teamId: string | null,
  ) {
    this.teamInboxIds = new Set(ids);
    this.teamInboxIdSnapshot = { team_id: teamId ?? null, ids };
  }),
  // The ids byIds omitted when asked about rows that left the live list while
  // claiming me (settleDisownClaims): byIds admits the runner and the owner
  // set, so these are no longer mine, and only the claim clears. The row
  // stays: a teammate's session may still be on my team board. sync(): the
  // cleared flags must persist, or the stale claim resurrects from IDB.
  clearDisownedClaims: sync(function (this: Draft, ids: string[]) {
    const meId = this.currentUser?._id?.toString?.();
    if (!meId) return;
    for (const id of ids) {
      const s = this.sessions[id];
      if (!s || !claimsViewer(s, meId)) continue;
      s.owned_by_me = false;
      s.owner_user_id = null;
    }
  }),
  setShowOldSessions: (show: boolean) =>
    get().updateClientUI({ inbox_show_old: show }),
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

  currentConversation: {},
  isolatedWorktreeMode: false,
  cloudSessionMode: false,
  cloudSharedCheckout: false,

  palette: { open: false, targets: [], targetType: null, initialMode: "root" },

  followLeaderId: null,
  followBlocked: false,
  followedBy: [],
  viewAnchor: null,
  setFollowLeader: (id: string | null, opts?: { fromBridge?: boolean }) => {
    const s = useInboxStore.getState();
    if (s.followLeaderId === id && !s.followBlocked) return;
    set({ followLeaderId: id, followBlocked: false });
    // Sibling windows (the huddle window, the main window) mirror the state.
    if (!opts?.fromBridge)
      broadcastGesture(
        { kind: "follow", leaderId: id, ts: Date.now() },
        bridgeUserId(s),
      );
  },
  setFollowBlocked: (blocked: boolean) => {
    if (useInboxStore.getState().followBlocked === blocked) return;
    set({ followBlocked: blocked });
  },
  setFollowedBy: (rows: FollowerRow[]) => {
    if (
      followersSig(useInboxStore.getState().followedBy) === followersSig(rows)
    )
      return;
    set({ followedBy: rows });
  },
  setViewAnchor: (anchor: ViewAnchor | null) => {
    if (sameViewAnchor(useInboxStore.getState().viewAnchor, anchor)) return;
    set({ viewAnchor: anchor });
  },

  openPalette: (opts?: {
    targets?: any[];
    targetType?:
      | "task"
      | "doc"
      | "plan"
      | "session"
      | "project"
      | "trigger"
      | "decision";
    mode?: string;
    initialQuery?: string;
    pick?: PalettePick;
  }) => {
    set({
      palette: {
        open: true,
        targets: opts?.targets || [],
        targetType: opts?.targetType || null,
        initialMode: opts?.mode || "root",
        initialQuery: opts?.initialQuery,
        pick: opts?.pick,
      },
    });
  },

  openSessionRename: (session: any) => {
    get().openPalette({
      targets: [session],
      targetType: "session",
      mode: "rename",
    });
  },

  closePalette: () => {
    set({
      palette: {
        open: false,
        targets: [],
        targetType: null,
        initialMode: "root",
      },
    });
  },

  togglePalette: () => {
    const { palette } = get();
    if (palette.open) {
      set({
        palette: {
          open: false,
          targets: [],
          targetType: null,
          initialMode: "root",
        },
      });
    } else {
      set({
        palette: {
          open: true,
          targets: [],
          targetType: null,
          initialMode: "root",
        },
      });
    }
  },

  setSessionTargetDevice,
  ...createComposeSlice(set, get),

  createModal: null,
  createModalDefaults: null,
  openCreateModal: (
    type: CreateModalKind,
    defaults?: { project_id?: string; plan_id?: string },
  ) => set({ createModal: type, createModalDefaults: defaults ?? null }),
  closeCreateModal: () => set({ createModal: null, createModalDefaults: null }),

  optimisticForkChildren: [],
  recentProjects: [],
  // Fed by the recent-projects query, so sync(): an action() would dispatch
  // the server's own answer back to it on every push.
  setRecentProjects: sync(function (
    this: Draft,
    projects: Array<{ path: string; count: number; lastActive: number }>,
  ) {
    this.recentProjects = projects;
  }),
  recentProjectsByDevice: {},
  setRecentProjectsForDevice: sync(function (
    this: Draft,
    deviceId: string,
    projects: Array<{
      path: string;
      count: number;
      lastActive: number;
      suggested?: boolean;
    }>,
  ) {
    this.recentProjectsByDevice[deviceId] = projects;
  }),
  setAnchorCleanChat: action(function (
    this: Draft,
    anchorId: string,
    on: boolean,
  ) {
    const row = (this as any).anchors?.[anchorId];
    if (row) row.clean_chat = on;
  }),
  sessionThreads: null,
  wallet: null,
  sessionMetricsAggregate: null,

  // Trigger verbs mirror the server's applyPause/Resume/RunNow/Cancel/
  // Reactivate on the draft; the same-named dispatch side effects run them.
  // Deleting a row in a localFirst collection auto-plants an exclude
  // tombstone (mutativeMiddleware), so the next webList snapshot can't
  // resurrect it before the mutation commits.
  triggerAction: action(function (
    this: Draft,
    taskId: string,
    verb: "pause" | "resume" | "runNow" | "cancel" | "reactivate",
    /** runNow only: a focus for that one run (@codecast/org/orgReview ORG_REVIEW_FOCUSES). */
    focus?: string,
  ) {
    // A trigger the viewer can manage but does not OWN lives in
    // foreignTriggers, not agentTasks (see clientSyncRegistry) — the verbs are
    // the same, so the optimistic flip has to find the row in either.
    const t =
      (this.agentTasks as any)[taskId] ?? (this.foreignTriggers as any)[taskId];
    if (!t) return;
    const now = Date.now();
    switch (verb) {
      case "pause":
        t.status = "paused";
        break;
      case "resume":
        t.status = "scheduled";
        break;
      // The request stamps flip here too, so a surface that reads them (the
      // Head of People's offer) shows the run starting in the same tick.
      case "runNow":
        t.status = "scheduled";
        t.run_at = now;
        t.requested_run_source = "manual";
        t.requested_run_focus = focus;
        break;
      case "cancel":
        t.status = "completed";
        break;
      case "reactivate":
        t.status = "scheduled";
        t.run_at =
          now +
          (t.schedule_type === "recurring" && t.interval_ms
            ? t.interval_ms
            : 60_000);
        break;
    }
  }),
  deleteTrigger: action(function (this: Draft, taskId: string) {
    delete (this.agentTasks as any)[taskId];
    delete (this.foreignTriggers as any)[taskId];
  }),
  // The stub the server row supersedes through the agentTasks altKey (client_key).
  addProjectSource: action(
    function (
      this: Draft,
      projectId: string,
      source: { channel_id?: string; event?: string; title: string },
      clientKey: string,
    ) {
      const event_type = source.channel_id ? "chat_message" : source.event!;
      (this.agentTasks as any)[clientKey] = {
        _id: clientKey,
        client_key: clientKey,
        project_id: projectId,
        title: source.title,
        prompt: "",
        schedule_type: "event",
        event_filter: {
          event_type,
          ...(source.channel_id ? { channel_id: source.channel_id } : {}),
        },
        status: "scheduled",
        mode: "apply",
        retry_count: 0,
        run_count: 0,
        created_at: Date.now(),
      };
    },
    { targets: (_state, id) => [`projects:${id}`] },
  ),
  stopHostedTurn: action(function (this: Draft, conversationId: string) {
    const row = (this.sessions as any)[conversationId];
    if (row) row.agent_status = "idle";
  }),
  setTriggerInterval: action(function (
    this: Draft,
    taskId: string,
    intervalMs: number,
  ) {
    const t =
      (this.agentTasks as any)[taskId] ?? (this.foreignTriggers as any)[taskId];
    if (!t || t.schedule_type !== "recurring") return;
    // The next run keeps its place in the old cadence's clock: what the
    // server's applyTaskUpdate does when the interval changes.
    const last = typeof t.last_run_at === "number" ? t.last_run_at : Date.now();
    t.interval_ms = intervalMs;
    if (t.status === "scheduled")
      t.run_at = Math.max(Date.now(), last + intervalMs);
  }),
  // Mirrors the server's applyTaskUpdate on the draft. The stored
  // event_filter is the server's to write (it resolves the project's repo),
  // so an event schedule only clears the cadence fields here.
  editTrigger: action(function (
    this: Draft,
    taskId: string,
    fields: TriggerEdit,
  ) {
    const t =
      (this.agentTasks as any)[taskId] ?? (this.foreignTriggers as any)[taskId];
    if (t && !isTriggerEditable(t.status)) return false;
    if (!t) return true;
    if (fields.title !== undefined) t.title = fields.title.trim() || t.title;
    if (fields.prompt?.trim()) t.prompt = fields.prompt.trim();
    if (fields.mode !== undefined)
      t.mode = fields.mode === "apply" ? "apply" : "propose";
    if (fields.agent_type !== undefined)
      t.agent_type = fields.agent_type || "claude";
    if (fields.project_path !== undefined)
      t.project_path = fields.project_path || undefined;
    if (fields.schedule_type === "recurring" && fields.interval_ms) {
      t.schedule_type = "recurring";
      t.interval_ms = fields.interval_ms;
      t.run_at = fields.run_at ?? Date.now() + fields.interval_ms;
    } else if (fields.schedule_type === "event") {
      t.schedule_type = "event";
      t.run_at = undefined;
      t.interval_ms = undefined;
    } else if (fields.schedule_type === "once") {
      t.schedule_type = "once";
      t.run_at = fields.run_at ?? Date.now();
      t.interval_ms = undefined;
    } else if (fields.schedule_type === undefined) {
      if (fields.interval_ms !== undefined) t.interval_ms = fields.interval_ms;
      if (fields.run_at !== undefined) t.run_at = fields.run_at;
    }
    return true;
  }),
  dropRows: sync(function (this: Draft, key: string, ids: string[]) {
    const coll = (this as any)[key];
    if (!coll) return;
    for (const id of ids) if (id in coll) delete coll[id];
  }),
  activeProjectPath: null,
  activeProjectFilter: null,
  chipFilterExclude: false,
  extraProjectFilters: [],
  setActiveProjectFilter: action(function (
    this: Draft,
    name: string | null,
    path?: string | null,
    exclude?: boolean,
    extras?: ProjectFilterTerm[],
  ) {
    setProjectFilterHeadInDraft(this, name, path, exclude, extras);
  }),
  // Shift-click on a project chip: toggle ONE term of the project filter
  // without disturbing the rest (toggleFilterTerm has the arithmetic).
  toggleProjectFilterTerm: action(function (
    this: Draft,
    name: string,
    path: string | null,
    exclude: boolean,
  ) {
    if (!this.activeProjectFilter) {
      // First term: identical to a plain/alt click, including clearing the
      // label axis — the sibling action's exact logic.
      setProjectFilterHeadInDraft(this, name, path, exclude);
      return;
    }
    const prev = snapshotInboxViewFromDraft(this);
    const [head] = chipProjectFilters(this);
    const next = toggleFilterTerm(head, this.extraProjectFilters ?? [], {
      id: name,
      path,
      exclude,
    });
    this.activeProjectFilter = next.head?.id ?? null;
    this.activeProjectPath = next.head?.path ?? null;
    this.chipFilterExclude = next.head ? next.head.exclude : false;
    this.extraProjectFilters = next.extras;
    commitChipFilterChange(this, prev);
  }),

  activeBucketFilter: null,
  extraBucketFilters: [],
  setActiveBucketFilter: action(function (
    this: Draft,
    bucketId: string | null,
    exclude?: boolean,
    extras?: BucketFilterTerm[],
  ) {
    setBucketFilterHeadInDraft(this, bucketId, exclude, extras);
  }),
  // Shift-click: toggle ONE term of the label filter without disturbing the
  // rest (toggleFilterTerm has the arithmetic).
  toggleBucketFilterTerm: action(function (
    this: Draft,
    bucketId: string,
    exclude: boolean,
  ) {
    if (!this.activeBucketFilter) {
      // First term: identical to a plain/alt click, including clearing the
      // project axis — the sibling action's exact logic.
      setBucketFilterHeadInDraft(this, bucketId, exclude);
      return;
    }
    const prev = snapshotInboxViewFromDraft(this);
    const [head] = chipBucketFilters(this);
    const next = toggleFilterTerm(head, this.extraBucketFilters ?? [], {
      id: bucketId,
      exclude,
    });
    this.activeBucketFilter = next.head?.id ?? null;
    this.chipFilterExclude = next.head ? next.head.exclude : false;
    this.extraBucketFilters = next.extras;
    commitChipFilterChange(this, prev);
  }),
  inboxViewMode: () => resolveInboxViewMode(get().clientState.ui),
  setInboxViewMode: (mode: InboxViewMode) => {
    const state = get();
    const prev = snapshotInboxViewFromDraft(state);
    // inbox_flat_view stays coherent so existing flat-view readers keep working:
    // both flat modes ("recent"/"time") flatten for an older reader.
    state.updateClientUI({
      inbox_view_mode: mode,
      inbox_flat_view: mode === "time" || mode === "recent",
    });
    // A frozen recent order is meaningless once you leave recent — drop it so a
    // later return to recent starts live.
    if (mode !== "recent") state.thawRecentOrder();
    pushInboxViewHistory(prev, snapshotInboxViewFromDraft(get()));
  },
  // Steps through the tabs the panel shows, so the key never lands on a
  // grouping without a tab. With no panel showing them there is nothing to
  // cycle.
  cycleInboxViewMode: () => {
    const state = get();
    const cycle = state.inboxViewModesShown;
    if (!cycle?.length) return;
    state.setInboxViewMode(
      cycle[(cycle.indexOf(state.inboxViewMode()) + 1) % cycle.length],
    );
  },
  setSessionManualOrders: (keys: Record<string, number>) => {
    const current = get().clientState.ui?.inbox_manual_order ?? {};
    get().updateClientUI({ inbox_manual_order: { ...current, ...keys } });
  },

  recentVisits: [],
  recordRecentVisit: sync(function (
    this: Draft,
    visit: Omit<RecentVisit, "ts">,
  ) {
    recordVisitInDraft(this, visit);
  }),

  // Same cursors recordSessionView writes when LEAVING a session, written
  // here on demand: expanding a session card on the Threads page is reading
  // it, so its unread badge (message_count > _seenMessageCount) clears.
  markSessionSeen: sync(function (this: Draft, id: string) {
    if (!id) return;
    const count =
      this.conversations[id]?.message_count ?? this.sessions[id]?.message_count;
    if (typeof count === "number") this._seenMessageCount[id] = count;
    this._seenUpToAt[id] = Date.now();
  }),
  ...createSteerComposerSlice(get),
  ...createBucketsAndReadsSlice(get),
  // =====================
  // ACTIONS (wrapped by middleware: mutative draft + server dispatch)
  // =====================

  // Stash = set aside WITHOUT killing (Stashed bucket, agent keeps running).
  // `hidden` = "Stash and hide": the stash survives trigger wakes; a plain
  // stash pops back into the inbox on the next one (server rule in
  // pendingMessages.enqueuePendingMessage, predicate isStashHidden).
  stashSession: action(function (
    this: Draft,
    id: string,
    opts?: { hidden?: boolean },
  ) {
    soundDismiss();
    const hidden = !!opts?.hidden;
    announceHide(
      this,
      "stash",
      hideSessionInDraft(this, id, "stash", Date.now(), hidden),
      hidden,
    );
  }),

  // Kill = done with it. The server tears the agent down on the hide data
  // transition (dispatch.applyPatches sees inbox_dismissed_at flip), so this
  // action only has to move the rows; every kill path gets the teardown
  // without remembering to ask for it. (The persisted field keeps its
  // historical name inbox_dismissed_at and the UI calls the bucket "Closed";
  // the server's kill transition additionally stamps inbox_killed_at, which is
  // what actually marks the row retired.)
  killSession: action(function (this: Draft, id: string) {
    soundKill();
    announceHide(this, "kill", hideSessionInDraft(this, id, "kill"));
  }),

  // Close = done looking at it (closeInDraft): never cancels a wake and never
  // cuts a turn off. Kill stays the retirement, in the card's menu.
  closeSession: action(function (this: Draft, id: string) {
    return closeInDraft(this, [id]);
  }),
  closeSessions: action(function (this: Draft, ids: string[]) {
    if (ids.length === 0) return;
    return closeInDraft(this, ids);
  }),

  // Delete for good (sessionDelete.deleteSession, by action name): the server
  // tears the agent down, removes the row and its content, and tombstones the
  // session id so the daemon never recreates it. Owner-only; the menus offer it
  // only on the viewer's own rows.
  deleteSession: action(function (this: Draft, id: string) {
    advanceSelection(this, sessionPastRemoved(this, [id]));
    delete this.sessions[id];
    delete this.conversations[id];
    dropCachedMessages(this, id);
    delete this.pendingMessages[id];
    broadcastGesture(
      { kind: "forget", ids: [id], ts: Date.now() },
      bridgeUserId(this),
    );
  }),

  // Bulk kill ("Kill all" on the Stashed bucket): one action so the patches
  // ride a single dispatch and the kill sound plays once, not N times. Scale
  // is the user-curated stash list (tens) — each row NEEDS its own server
  // patch anyway (the per-conversation hide transition is what enqueues the
  // agent teardown), so the markSessionsDismissed storm concern doesn't apply.
  killSessions: action(function (this: Draft, ids: string[]) {
    if (ids.length === 0) return;
    soundKill();
    // "Kill all" is ONE user gesture: one timestamp for every row it stamps and
    // for the single merged broadcast (the sound plays once for the same reason).
    // Per-row Date.now() drifts across a long sweep, so the message's timestamp
    // matched only the last row — every sibling lock planted for an earlier row
    // held a value the server would never echo, and so would never retire.
    const now = Date.now();
    const merged: HideResult = {
      hidden: [],
      forgotten: [],
      writes: {},
      ts: now,
    };
    for (const id of ids) {
      const r = hideSessionInDraft(this, id, "kill", now);
      merged.hidden.push(...r.hidden);
      merged.forgotten.push(...r.forgotten);
      Object.assign(merged.writes, r.writes);
    }
    announceHide(this, "kill", merged);
  }),

  // Bulk-dismiss a precomputed set of sessions locally (instant, optimistic). A
  // sync() — NOT action() — on purpose: action() auto-dispatches one server patch
  // per mutated conversation, so dismissing thousands would be a dispatch storm.
  // The caller persists authoritatively with ONE paginated server mutation
  // (conversations.dismissStaleInboxSessions) instead. Skips already-dismissed
  // rows. Used by the "dismiss old sessions" inbox prompt.
  markSessionsDismissed: sync(function (this: Draft, ids: string[]) {
    const now = Date.now();
    const stamped: string[] = [];
    for (const id of ids) {
      const sess = this.sessions[id];
      if (sess && !sess.inbox_dismissed_at) {
        sess.inbox_dismissed_at = now;
        stamped.push(id);
      }
      if (
        this.conversations[id] &&
        !(this.conversations[id] as any).inbox_dismissed_at
      ) {
        (this.conversations[id] as any).inbox_dismissed_at = now;
      }
    }
    // The bulk sweep is the highest-volume dismissal path there is, and every
    // row it stamps is one a sibling window would otherwise re-put un-dismissed
    // — dozens of sessions climbing back into the inbox at once. One message
    // for the whole sweep, carrying only the ids actually stamped.
    //
    // mode:"kill" is the shape (it writes inbox_dismissed_at). The receiver's
    // kill also clears stash/pin, which this action doesn't — a no-op in
    // practice, since the caller's stale set already excludes hidden and pinned
    // rows, and the receiver's ts guard protects a sibling's newer pin anyway.
    if (stamped.length) {
      broadcastGesture(
        { kind: "hide", mode: "kill", ids: stamped, ts: now },
        bridgeUserId(this),
      );
    }
  }),

  // Optimistic clear of the API-error banner flag — the blocked-sessions
  // banner's per-row "never restart this" decision. Same shape as
  // markSessionsDismissed: local sync() for the instant UI, the caller
  // persists with ONE server mutation (accountSwitch.acknowledgeBlocked).
  markBlockedAcknowledged: sync(function (this: Draft, ids: string[]) {
    for (const id of ids) {
      const sess = this.sessions[id];
      if (sess) {
        sess.pending_api_error = false;
        sess.pending_api_error_kind = null;
        sess.pending_api_error_at = null;
      }
      const conv = this.conversations[id] as any;
      if (conv) {
        conv.pending_api_error = false;
        conv.pending_api_error_kind = null;
        conv.pending_api_error_at = null;
      }
    }
  }),

  // Optimistic "revive is in flight" stamp for the blocked-sessions banner's
  // continue/switch actions. pending_api_error is server-derived (it clears
  // only when the agent resumes and its new output syncs), so a direct clear
  // here would be stomped by the next session sync. Instead the stamp is a
  // separate local map that classification (placeInboxRows) and the
  // banner/pill exclusion read through freshReviveRequestIds — the sessions
  // move to WORKING instantly, and if the revive never lands the stamp ages
  // out (BLOCKED_REVIVE_TTL_MS) and the blocked state honestly resurfaces.
  markBlockedReviveRequested: sync(function (this: Draft, ids: string[]) {
    const now = Date.now();
    // Prune expired stamps on write so the map never accumulates.
    for (const [id, at] of Object.entries(this.blockedReviveRequestedAt)) {
      if (now - at > BLOCKED_REVIVE_TTL_MS)
        delete this.blockedReviveRequestedAt[id];
    }
    for (const id of ids) this.blockedReviveRequestedAt[id] = now;
  }),

  // Honest revert when the revive mutation fails outright.
  clearBlockedReviveRequested: sync(function (this: Draft, ids: string[]) {
    for (const id of ids) delete this.blockedReviveRequestedAt[id];
  }),
  dropRevokedConversations: sync(function (
    this: Draft,
    ids: string[],
    descendantsOnly = false,
  ) {
    const ts = Date.now();
    const scope = descendantsOnly ? "descendants" : undefined;
    revokeCachedAccess(this, dropRowFieldLocks, ids, ts, scope);
    broadcastGesture({ kind: "revoke", ids, ts, scope }, bridgeUserId(this));
  }),

  dropCachedMessagesDurably: sync(function (this: Draft, id: string) {
    const ts = Date.now();
    revokeCachedAccess(this, dropRowFieldLocks, [id], ts, "messages");
    broadcastGesture(
      { kind: "revoke", ids: [id], scope: "messages", ts },
      bridgeUserId(this),
    );
  }),

  pruneGhostSessions: sync(function (
    this: Draft,
    ids: string[],
    opts?: { serverDeleted?: boolean },
  ) {
    const now = Date.now();
    const removed: string[] = [];
    for (const id of ids) {
      // Nothing here to remove → do nothing at all. Callers re-fire on ids they
      // already pruned (ConversationView's 3s retry, ComposeView's unmount), and
      // acting on an absent row is pure downside: the excludes are STICKY, so
      // planting them for a row this window never held blinds it if that id ever
      // arrives on a later crawl, and the broadcast would order sibling windows
      // to drop a row on evidence this window doesn't have.
      if (!(id in this.sessions) && !(id in this.conversations)) continue;
      if (dropSessionInDraft(this, id, now, opts?.serverDeleted))
        removed.push(id);
    }
    if (removed.length)
      broadcastGesture(
        { kind: "forget", ids: removed, ts: now },
        bridgeUserId(this),
      );
  }),

  applyGestureBridge: sync(function (this: Draft, msg: GestureMessage) {
    applyGestureInDraft(this, msg);
  }),

  removeAuthorizedScopeRows: sync(function (
    this: Draft,
    collection: FeedCollection,
    ids: string[],
  ) {
    noteAuthorizedDeletes(collection, ids);
    const rows = (this as any)[collection];
    for (const id of ids) {
      if (rows) delete rows[id];
      if (collection === "sessions") {
        delete this.conversations[id];
        delete this.messages[id];
      }
    }
    if (collection === "sessions") noteAuthorizedDeletes("conversations", ids);
  }),

  // Release every pending FIELD lock on these rows that is past the settle
  // window. A lock protects an in-flight local write until the server echoes
  // the value; a lock whose echo never comes (the write was superseded — a
  // remote kill cleared the pin this device had just dispatched, so no later
  // row ever carried the pinned value back) would re-assert the local value
  // over every authoritative row forever. Past HIDDEN_OVERRIDE_SETTLE_MS the
  // compare's carve-out (inboxOverlays) already stops treating the row as an
  // intentional deviation, so the heal that follows must let the authoritative
  // row land: same bound, one rule (the hidden reconcile applies it to its own
  // field in lockedLocal). Found by the two-replica simulation, 2026-09-01.
  releaseSettledFieldLocks: sync(function (this: Draft, ids: string[]) {
    const now = Date.now();
    const wanted = new Set(ids);
    const pending = (original(this) as InboxStoreState).pending;
    for (const [key, entry] of Object.entries(pending)) {
      if ((entry as any)?.type !== "field") continue;
      const parts = key.split(":");
      if (parts.length < 3 || !wanted.has(parts[1])) continue;
      const ts = (entry as any).ts;
      if (ts == null || now - ts < HIDDEN_OVERRIDE_SETTLE_MS) continue;
      delete this.pending[key];
    }
  }),

  // The digest compare's heal for rows hydrated by id (sync-convergence C7):
  // a returned row proves it is visible, so lift any planted exclude; release
  // the settled locks so the authoritative fields win; then the ordinary
  // delta merge. One applier for the web hook and the simulation.
  applyHealedSessions: (ids: string[], rows: InboxSession[]) => {
    const store = get();
    store.releaseSettledFieldLocks(ids);
    if (!rows.length) return;
    store.clearFeedExcludes(
      "sessions",
      rows.map((r) => String(r._id)),
    );
    store.syncTable("sessions", rows);
  },

  clearFeedExcludes: sync(function (
    this: Draft,
    collection: FeedCollection,
    ids: string[],
  ) {
    for (const id of ids) {
      if (this.pending[`${collection}:${id}`]?.type === "exclude")
        delete this.pending[`${collection}:${id}`];
      if (
        collection === "sessions" &&
        this.pending[`conversations:${id}`]?.type === "exclude"
      ) {
        delete this.pending[`conversations:${id}`];
      }
    }
  }),

  // Flag a cached conversation whose server row turned out to be deleted (a
  // dispatch hit "conversation_deleted"). The never-prune cache keeps rendering
  // it; this flag lets the view say so and offer restore instead of silently
  // failing. sync() — local bookkeeping only; no server row exists to patch,
  // and since the server never syncs this conversation again the flag sticks.
  markServerDeleted: sync(function (this: Draft, convId: string) {
    const sess = this.sessions[convId] as any;
    if (sess) sess.server_deleted = true;
    const conv = this.conversations[convId] as any;
    if (conv) conv.server_deleted = true;
  }),

  // ── Sync-log write acks (design D8) ─────────────────────────────────────────
  // Stamp the sync-log positions a dispatch landed at onto the pending entries
  // that dispatch created. Keys derive from the dispatched (table-grouped)
  // patches through the registry's table→storeKey mapping — the same rows the
  // engine's auto-pending derived its entries from. Guard: only entries whose
  // `ts` predates the dispatch send get the ack; a newer local write replaced
  // the entry object (auto-pending makes fresh objects), so an older write's
  // ack can never retire it. If the scope cursor already passed the position,
  // retire immediately (the ack raced the applier). sync() — local bookkeeping.
  //
  // The ack is also announced on the cross-window gesture bridge: sibling
  // windows hold mirrored locks for this write (planted by the bridge's own
  // hide/pin/fields message, or by the host from this window's replicated
  // rows) and retire them at the same position — they have no dispatch of
  // their own to be acknowledged. `local` marks the bridged receipt, which
  // stamps and does not re-announce.
  stampSyncAck: sync(function (
    this: Draft,
    patches: any,
    ack: Array<{ scope_key: string; position: number }>,
    sentAt: number,
    opts?: {
      local?: boolean;
      lockIds?: ReadonlySet<string> | readonly string[];
    },
  ) {
    if (!stampSyncAckInDraft(this, patches, ack, sentAt, opts?.lockIds)) return;
    if (!opts?.local) {
      // A sibling stamps by the same lock ids (a lock with none falls back to the value guard).
      const lockIds = opts?.lockIds ? [...opts.lockIds] : undefined;
      broadcastGesture(
        {
          kind: "ack",
          patches,
          ack,
          sentAt,
          ts: Date.now(),
          ...(lockIds ? { lockIds } : {}),
        },
        bridgeUserId(this),
      );
    }
  }),

  // Retire every pending entry whose ack says its write landed at or below the
  // position this scope has now applied through. Called by the log applier
  // BEFORE it overlays the range's stage-two rows, so the authoritative
  // post-write state lands unblocked (review: retiring after the apply strands
  // a diverged field with no lock and no re-fetch). sync() — local bookkeeping.
  //
  // `restore` (a follower, whose host sends the page's rows before its
  // cursor): the rows already landed under the lock, so each retired lock
  // hands its row the newest value it hid (retireAckedLockInDraft).
  // A follower's own write, echoed back by the host (forgetSeenBeforeOwnEcho
  // in sync-replication.ts): the host rows its locks recorded before predate
  // that write, so an acknowledgement must not land one of them.
  forgetLockSeen: sync(function (
    this: Draft,
    keys: string[],
    rowPrefixes: string[] = [],
  ) {
    const forget = (key: string) => {
      const entry = this.pending[key] as any;
      if (entry?.type === "field" && entry.seen) delete entry.seen;
    };
    for (const key of keys) forget(key);
    if (rowPrefixes.length > 0) {
      for (const key of Object.keys(this.pending))
        if (rowPrefixes.some((p) => key.startsWith(p))) forget(key);
    }
  }),

  retireAckedPending: sync(function (
    this: Draft,
    scopeKey: string,
    upTo: number,
    opts?: { restore?: boolean },
  ) {
    retireScopeAck(this, scopeKey, upTo, !!opts?.restore);
  }),

  // A `member`/`scope_removed` row in the team's scope: the departed user's
  // rows leave the team feed cache for that team. Keyed by the runner
  // (user_id), the same key the server's team scan uses, so a role's seat row
  // leaves with its host. A rejoin needs no lifting: the cache has no
  // excludes, and the live page re-adds the rows the server serves again.
  purgeMemberTeamRows: sync(function (
    this: Draft,
    teamId: string,
    userId: string,
  ) {
    for (const key of teamFeedKeys(this, teamId)) {
      const rows = this.feedConversations[key] as any[];
      const kept = rows.filter((c) => String(c?.user_id) !== userId);
      if (kept.length !== rows.length) this.feedConversations[key] = kept;
    }
  }),

  dropTeamFeedCache: sync(function (this: Draft, teamId: string) {
    dropTeamFeedCacheIn(this, teamId);
  }),

  ...createScopeReplayActions(get, applyIncomingSyncRows, retireScopeAck),
  ...createScopeSubscriptionSlice(sync),

  // Drop a syncMeta key outright (recordSyncMeta only advances). Used for log
  // cursor resets: scope revocation and retention resync. A scope cursor's
  // page-session stamp goes with it: the floors must wait for the restamp.
  clearSyncMeta: sync(function (this: Draft, key: string) {
    clearSyncMetaInDraft(this, key);
  }),

  applyCargoFields: sync(function (
    this: Draft,
    coll: CargoCollection,
    id: string,
    fields: Record<string, any>,
    unset: string[],
  ): boolean {
    return applyCargoIn(this, { coll, id, fields, unset });
  }),

  // A whole sync-log page in one draft. Every action pays for an IDB diff of
  // each collection it touched and a pass over every store subscriber, both
  // O(collection), so applying a 500-row page row by row froze the tab for
  // seconds per page while a backfill restamp drained (2026-10-08: 21 ms a
  // row against 22k tasks and 18k docs). Returns applyCargoFields' answer per
  // item, in order.
  applyCargoBatch: sync(function (this: Draft, items: CargoItem[]): boolean[] {
    return items.map((item) => applyCargoIn(this, item));
  }),

  noteSyncLogApply: (direct: number, refetch: number) => {
    if (!direct && !refetch) return;
    set((s: any) => ({
      syncLogApplyStats: {
        direct: s.syncLogApplyStats.direct + direct,
        refetch: s.syncLogApplyStats.refetch + refetch,
      },
    }));
  },

  // Clear every crawl watermark belonging to one sync-log scope, so the next
  // crawl runs as a FULL backfill (design D7 resync / D5 scope_added): the
  // tasks and docs crawls (several keys per scope, project_path variants) and,
  // for the viewer's personal scope, the sessions floor, recut with the
  // warm-cache probe that carries what left the inbox scan while the log had
  // a hole. The bump supersedes a crawl already walking that scope.
  clearCrawlMetaForScope: sync(function (this: Draft, scopeKey: string) {
    resetScopeCrawl(this, scopeKey);
  }),

  switchAgent: sync(function (
    this: Draft,
    currentId: string,
    targetAgentType: string,
  ) {
    if (this.sessions[currentId])
      this.sessions[currentId].agent_type = targetAgentType;
    if (this.conversations[currentId])
      this.conversations[currentId].agent_type = targetAgentType;
    if (this.currentConversation.conversationId === currentId) {
      this.currentConversation.agentType = targetAgentType;
    }
    return currentId;
  }),

  // Bring a stashed/dismissed session (and its hidden children) back into the
  // active inbox. Clears ALL THREE hide flags — un-hiding is un-hiding.
  //
  // inbox_killed_at has to go with them. Restore is one of the three sanctioned
  // revivals (with an explicit send and Restart), and it is the only one that
  // reaches a row killed through the killSession MUTATION (the web's
  // convCommand("killSession") — the Killed shelf's kill-and-complete, and
  // older clients), which stamps the marker WITHOUT inbox_dismissed_at.
  // (`cast kill` and the web's own kill action both write inbox_dismissed_at
  // too, so those rows were already covered.) The server's un-kill mirror can't
  // cover a marker-only row for us: it fires only when the patch clears
  // inbox_dismissed_at on a row that already had it (dispatch.ts
  // `wasDismissed`), so it would keep being hidden by shouldShowInInbox no
  // matter how often the user pressed restore. Clearing all three is also
  // exactly the un-kill SHAPE the dispatch guard demands before it will honor a
  // kill-clear at all, and what `cast undismiss` writes.
  restoreSession: action(function (this: Draft, id: string) {
    const now = Date.now();
    const childIds = Object.values(
      this.sessions as Record<string, InboxSession>,
    )
      .filter((s) => isSessionHidden(s) && s.parent_conversation_id === id)
      .map((s) => s._id);
    const allIds = [id, ...childIds];
    for (const sid of allIds) {
      if (this.sessions[sid]) {
        this.sessions[sid].inbox_dismissed_at = null;
        this.sessions[sid].inbox_stashed_at = null;
        this.sessions[sid].inbox_snoozed_until = null;
        this.sessions[sid].inbox_killed_at = null;
      }
      const conv = this.conversations[sid] as any;
      if (conv) {
        conv.inbox_dismissed_at = null;
        conv.inbox_stashed_at = null;
        conv.inbox_snoozed_until = null;
        conv.inbox_killed_at = null;
      }
    }
    declareViewNav("gesture");
    this.currentSessionId = id;
    setDismissedView(this, null);
    recordCurrentConversationPointer(this, id);
    // Sibling windows converge on the same clear (gestureBridge.ts) — but only
    // the flags: the view move above is this window's alone.
    broadcastGesture(
      { kind: "restore", ids: allIds, ts: now },
      bridgeUserId(this),
    );
  }),

  snoozeSession: action(function (this: Draft, id: string, until: number) {
    const ids = [
      id,
      ...Object.values(this.sessions)
        .filter((row) => nestParentIdOf(row) === id)
        .map((row) => row._id),
    ];
    const next = nextSessionPastRemoved(
      computeVisualOrder(this),
      id,
      new Set(ids),
    );
    if (!setSessionSnoozeInDraft(this, id, until)) return;
    for (const sid of ids.slice(1)) setSessionSnoozeInDraft(this, sid, until);
    if (ids.includes(this.currentSessionId ?? "")) {
      declareViewNav("gesture");
      this.currentSessionId = next?._id ?? null;
      recordCurrentConversationPointer(this, next?._id);
      syncActiveInboxTabPath(this, next?._id ?? null);
    }
    if (ids.includes(this.viewingDismissedId ?? ""))
      setDismissedView(this, null);
    if (ids.includes(this.sidePanelSessionId ?? ""))
      this.sidePanelSessionId = next?._id ?? null;
  }),

  wakeSnoozedSession: action(function (this: Draft, id: string) {
    const now = Math.floor(Date.now() / 60_000) * 60_000;
    if (!setSessionSnoozeInDraft(this, id, now)) return;
    for (const sid of Object.values(this.sessions)
      .filter((row) => nestParentIdOf(row) === id && row.inbox_snoozed_until)
      .map((row) => row._id)) {
      setSessionSnoozeInDraft(this, sid, now);
    }
  }),

  deferSession: action(function (this: Draft, id: string) {
    const now = Date.now();
    clearSessionSnoozeInDraft(this, id);
    if (this.sessions[id]) {
      this.sessions[id].is_deferred = true;
      // The server field, on the session row: the sessions→conversations
      // field-whitelist dispatch carries it even when the conversations meta
      // row doesn't exist yet (session never opened on this client).
      this.sessions[id].inbox_deferred_at = now;
    }
    if (this.conversations[id])
      (this.conversations[id] as any).inbox_deferred_at = now;
  }),

  // The user files the row themselves: "this is dormant / done / still my
  // move". Same shape as deferSession: a stamp on the row that any later
  // activity expires (the server honors it only while >= updated_at, so a
  // wake un-files it with no clearing write). The row moves into the chosen
  // section locally at once, whatever the classifier thought.
  setSessionRest: action(function (this: Draft, id: string, rest: UserRest) {
    const now = Date.now();
    clearSessionSnoozeInDraft(this, id);
    if (this.sessions[id]) {
      this.sessions[id].user_rest = rest;
      this.sessions[id].inbox_rest = rest;
      this.sessions[id].inbox_rest_at = now;
    }
    if (this.conversations[id]) {
      (this.conversations[id] as any).inbox_rest = rest;
      (this.conversations[id] as any).inbox_rest_at = now;
    }
  }),

  pinSession: action(function (this: Draft, id: string) {
    clearSessionSnoozeInDraft(this, id);
    const newPinned = !this.sessions[id]?.is_pinned;
    const now = Date.now();
    const pinnedAt = newPinned ? now : null;
    if (this.sessions[id]) {
      this.sessions[id].is_pinned = newPinned;
      this.sessions[id].inbox_pinned_at = pinnedAt;
    }
    // Pin is a pure ORDERING gesture, never a revival: it leaves
    // inbox_killed_at (as it already leaves inbox_dismissed_at/inbox_stashed_at)
    // exactly where it is. The sanctioned revivals are an explicit send,
    // Restart, and undismiss — and the server's dispatch rail now DROPS a
    // kill-clear that isn't itself an un-kill, so clearing it optimistically
    // only bought a flicker of a retired row rendering alive until the
    // round-trip put it back. A killed row stays reachable while pinned:
    // shouldShowInInbox keeps `inbox_killed_at && inbox_pinned_at` in the inbox
    // precisely so pinning is how you hold onto one.
    if (this.conversations[id]) {
      (this.conversations[id] as any).inbox_pinned_at = pinnedAt;
    }
    // Pin is a TOGGLE read off this window's row, so a sibling that never saw
    // the flip computes the opposite value from its stale row on the next
    // toggle (and its whole-row put un-pins what the user just pinned). The
    // broadcast therefore carries the RESOLVED value, not "toggle".
    broadcastGesture(
      { kind: "pin", id, pinned: newPinned, pinnedAt, ts: now },
      bridgeUserId(this),
    );
  }),

  // The person talked to a nested session (a flow station opened from its
  // decision): it stands alone in their inbox from now on, filed by its own
  // facts instead of riding a parent they never see (shared isAdoptedChild).
  // A top-level row needs nothing. Talking again refreshes the stamp, which
  // holds the adopted window's 30-day seat.
  adoptSession: action(function (this: Draft, id: string) {
    const row = this.sessions[id];
    if (!row || !isNestedIdentity(row)) return;
    const now = Date.now();
    row.inbox_adopted_at = now;
    const conv = this.conversations[id] as any;
    if (conv) conv.inbox_adopted_at = now;
  }),

  renameSession: action(function (this: Draft, id: string, title: string) {
    if (this.sessions[id]) this.sessions[id].title = title;
    if (this.conversations[id]) {
      this.conversations[id].title = title;
      this.conversations[id].title_is_custom = true;
    }
  }),

  // A session's character (docs/architecture/session-characters.md S2). Both
  // parts are optional and independent: pass a value to choose it, null to
  // fall back to the id's hash default. The fields ride the generic
  // conversation patch rail, so there is no named side effect; the server
  // normalizes an unknown face key or a blank name to a clear.
  setSessionCharacter: action(function (
    this: Draft,
    id: string,
    next: { avatar?: string | null; name?: string | null },
  ) {
    writeCharacterInDraft(this, id, next);
  }),

  // One gesture over a ticked selection: one action, so N rows ride a single
  // dispatch. The caller decides the policy (one face for all, or a distinct
  // face each) and hands over the resolved pairs — this only writes them.
  setSessionCharacters: action(function (
    this: Draft,
    entries: Array<{
      id: string;
      avatar?: string | null;
      name?: string | null;
    }>,
  ) {
    for (const e of entries) writeCharacterInDraft(this, e.id, e);
  }),

  switchProject: action(function (this: Draft, convId: string, path: string) {
    if (this.sessions[convId]) {
      this.sessions[convId].project_path = path;
      this.sessions[convId].git_root = path;
    }
    if (!this.conversations[convId]) {
      this.conversations[convId] = { _id: convId } as any;
    }
    this.conversations[convId].project_path = path;
    this.conversations[convId].git_root = path;
  }),

  // Generic local-first conversation patch. `conversations` is wired into the
  // server's applyPatches (every non-immutable field round-trips), so writing
  // here updates the UI instantly AND persists to Convex with no dedicated
  // side-effect — exactly how renameSession works. Mirrors onto sessions[] so
  // inbox and conversation views both reflect the change immediately. Fields in
  // the server's immutable set (is_private/team_visibility/status/agent_type)
  // are silently ignored server-side — use setPrivacy/setTeamVisibility/etc.
  patchConversation: action(function (
    this: Draft,
    id: string,
    fields: Record<string, any>,
  ) {
    if (this.sessions[id]) Object.assign(this.sessions[id], fields);
    if (!this.conversations[id]) this.conversations[id] = { _id: id } as any;
    Object.assign(this.conversations[id], fields);
    // Both of this action's real callers are USER GESTURES on the /sessions
    // surface, and both write the bridged hide/pin fields: handleTogglePin
    // sends { inbox_pinned_at }, handleToggleDismiss sends { inbox_stashed_at }
    // or { inbox_dismissed_at: null, inbox_stashed_at: null }. A hidden row
    // drops out of listInboxSessions, so a sibling inbox window can never learn
    // about them through the live channel either — its next whole-row put would
    // strip the flag in shared IDB and the session would climb back out of
    // Stashed. Announce the exact subset written; a patch touching none of the
    // four (rename, project switch, …) broadcasts nothing.
    const bridged = pickBridgedFields(fields);
    if (bridged)
      broadcastGesture(
        { kind: "fields", id, fields: bridged, ts: Date.now() },
        bridgeUserId(this),
      );
  }),

  // Rekey-only durable server flush. Stub writes are protected locally but
  // cannot be emitted as generic Convex patches until the real document id is
  // known. The local row already contains these values, so this action is a
  // deliberate no-op in memory; dispatch.ts validates/applies its explicit
  // field payload through the same generic conversation patch gate.
  flushResolvedSessionFields: action(function (
    _id: string,
    _fields: Record<string, any>,
  ) {}),

  _clearPostCreateBucketIntent: sync(function (
    this: Draft,
    conversationId: string,
    bucketId: string,
  ) {
    const clear = (row: any) => {
      if (row?._postCreateBucketId === bucketId) {
        delete row._postCreateBucketId;
      }
    };
    clear(this.sessions[conversationId]);
    clear(this.conversations[conversationId]);
  }),

  // The engine's undo replay (store/undo) writes the prior values through this
  // action's pipeline, so the draft here stays a no-op: the grouped patches
  // carry the exact field tombstones/values through the durable outbox, and
  // dispatch.ts applies them with the ordinary validated patch gate, so a
  // reload cannot lose the undo's server half.
  applyUndoPatches: action(function (
    _patches: Record<string, Record<string, Record<string, any>>>,
  ) {}),

  // Favorite is a plain conversation flag (server derives the favorites query
  // from is_favorite), so it rides applyPatches too. We also keep the synced
  // favorites list in sync optimistically so the sidebar updates without a
  // round-trip; the server re-derives it on the next sync.
  toggleFavorite: action(function (this: Draft, id: string) {
    const next = !isFavoriteInStore(this as any, id);
    if (this.sessions[id]) (this.sessions[id] as any).is_favorite = next;
    if (!this.conversations[id]) this.conversations[id] = { _id: id } as any;
    (this.conversations[id] as any).is_favorite = next;
    this.favorites = withFavoriteMembership(
      this.favorites as any[],
      id,
      next,
      this.conversations[id],
    );
  }),

  // The reader opened or dismissed an agent's pane offer. Same split as
  // setPrivacy: the field is immutable in the server's generic patch gate (it
  // is retired by anyone who can SEE the session, not only its owner), so the
  // authoritative write is the dismissBrowserPaneOffer side effect and this
  // patches local state. `at` is passed in rather than read here so the value
  // the server stores is the one the draft already holds — the field lock
  // retires on an exact echo.
  dismissBrowserPaneOffer: action(function (
    this: Draft,
    id: string,
    at: number,
  ) {
    const apply = (c: any) => {
      if (!c?.browser_pane_offer || c.browser_pane_offer.opened_at) return;
      c.browser_pane_offer = { ...c.browser_pane_offer, opened_at: at };
    };
    apply(this.sessions[id]);
    apply(this.conversations[id]);
  }),

  // Privacy/visibility live in the server's immutable applyPatches set because
  // flipping them re-resolves team sharing. So these actions optimistically
  // update local state, and the matching dispatch.ts SIDE_EFFECTS do the
  // authoritative write — same split as switchProject/resumeSession.
  setPrivacy: action(function (this: Draft, id: string, isPrivate: boolean) {
    patchConversationRows(this, id, (c) => {
      c.is_private = isPrivate;
      if (isPrivate) c.team_visibility = "private";
    });
  }),

  // The token is minted by the caller, not here, so the value the server
  // stores (dispatch setShareLink) is the one the draft already holds. Off
  // also clears the profile pin, which that token serves.
  setShareLink: action(function (
    this: Draft,
    id: string,
    token: string | null,
  ) {
    patchConversationRows(this, id, (c) => {
      c.share_token = token ?? null;
      if (!token) c.profile_pinned_at = undefined;
    });
  }),

  ...approvalCardActions,

  // `guestSuggestions` is localFirst, so removing the row plants an exclude
  // that holds over pushes racing the write. The side effects run
  // guestSuggestions.sendGuestSuggestionFor / dismissGuestSuggestionFor.
  // Awaitable: an answer proposal's card closes only once the server says it went in.
  sendGuestSuggestion: asyncAction(function (
    this: Draft,
    suggestionId: string,
    _body?: string,
  ) {
    delete this.guestSuggestions[suggestionId];
  }),
  dismissGuestSuggestion: action(function (this: Draft, suggestionId: string) {
    delete this.guestSuggestions[suggestionId];
  }),
  withdrawTeamSuggestion: action(function (
    this: Draft,
    suggestionId: string,
    _conversationId: string,
  ) {
    delete this.guestSuggestions[suggestionId];
  }),
  // The row leaves at once; the server sends it (or parks it again, if an
  // owner came back) and the session's own feeds show which.
  sendTeamSuggestionNow: action(function (
    this: Draft,
    suggestionId: string,
    _conversationId: string,
  ) {
    delete this.guestSuggestions[suggestionId];
  }),
  // One live proposal per author per question or permission: the stub takes
  // the place of the one it replaces, as the server does.
  // Awaitable: a refused proposal takes its painted stub back and says why.
  proposeAnswer: asyncAction(function (
    this: Draft,
    conversationId: string,
    toolUseId: string,
    body: string,
    clientKey: string,
    authorName: string,
  ) {
    const me = this.currentUser?._id ? String(this.currentUser._id) : null;
    for (const [id, r] of Object.entries(this.guestSuggestions) as Array<
      [string, any]
    >) {
      if (
        r?.kind === "answer" &&
        r.tool_use_id === toolUseId &&
        r.status === "pending" &&
        String(r.author_user_id) === me
      )
        delete this.guestSuggestions[id];
    }
    this.guestSuggestions[clientKey] = {
      _id: clientKey,
      client_key: clientKey,
      conversation_id: conversationId,
      author_user_id: me,
      guest_name: authorName,
      kind: "answer",
      tool_use_id: toolUseId,
      body: body.trim(),
      status: "pending",
      created_at: Date.now(),
    };
  }),
  proposePermission: asyncAction(function (
    this: Draft,
    conversationId: string,
    permissionId: string,
    decision: "approved" | "denied",
    clientKey: string,
    authorName: string,
  ) {
    const me = this.currentUser?._id ? String(this.currentUser._id) : null;
    for (const [id, r] of Object.entries(this.guestSuggestions) as Array<
      [string, any]
    >) {
      if (
        r?.kind === "permission" &&
        String(r.permission_id) === permissionId &&
        r.status === "pending" &&
        String(r.author_user_id) === me
      )
        delete this.guestSuggestions[id];
    }
    this.guestSuggestions[clientKey] = {
      _id: clientKey,
      client_key: clientKey,
      conversation_id: conversationId,
      author_user_id: me,
      guest_name: authorName,
      kind: "permission",
      permission_id: permissionId,
      decision,
      body: decision === "approved" ? "Allow" : "Deny",
      status: "pending",
      created_at: Date.now(),
    };
  }),

  // The same switch for every other shareable kind (convex publicShare.ts),
  // same caller-minted token. Patches every cached copy of the object
  // (SHARE_COLLECTIONS); a kind with no cached copy (calls) only dispatches.
  setObjectShareLink: action(function (
    this: Draft,
    kind: PublicShareKind,
    id: string,
    token: string | null,
  ) {
    for (const key of SHARE_COLLECTIONS[kind]) {
      const coll = (this as any)[key] as Record<string, any> | undefined;
      if (!coll) continue;
      for (const row of coll[id]
        ? [coll[id]]
        : Object.values(coll).filter((r: any) => r?._id === id)) {
        row.share_token = token ?? undefined;
      }
    }
  }),

  setTeamVisibility: action(function (
    this: Draft,
    id: string,
    visibility: "summary" | "full" | null,
  ) {
    patchConversationRows(this, id, (c) => {
      c.team_visibility = visibility ?? undefined;
      c.is_private = false;
    });
  }),

  // `bookmarks` is a localFirst list keyed by message_id: the add or remove
  // holds until listBookmarks agrees, and the toggleBookmark side effect does
  // the authoritative add/delete.
  toggleBookmark: action(function (
    this: Draft,
    conversationId: string,
    messageId: string,
  ) {
    const list = this.bookmarks as any[];
    const idx = list.findIndex((b) => b.message_id === messageId);
    if (idx !== -1) list.splice(idx, 1);
    // Prepend (not push) so a fresh bookmark lands at the top, matching the
    // server's newest-first ordering — otherwise it would flash at the bottom
    // until the next sync re-sorts it.
    else
      list.unshift({
        _id: `temp_${messageId}`,
        conversation_id: conversationId,
        message_id: messageId,
        created_at: Date.now(),
      });
  }),

  // `workflowRuns` is localFirst: the run reads as running from the press,
  // and the lock retires when the server's settle echoes the same status.
  // The respondToGate side effect runs workflow_runs.respondToGate.
  respondToGate: action(function (
    this: Draft,
    runId: string,
    _response: string,
  ) {
    const run = this.workflowRuns[runId] as any;
    if (run?.status === "paused") run.status = "running";
  }),

  // Send a user message to Convex through the store's normal sync. As an
  // action() it rides the same persist + dispatch-outbox pipeline as every
  // other store mutation: the call is queued in the outbox before firing and
  // redriven on next load, so a reload mid-send can never drop the message
  // (dispatch.sendMessage dedups on client_id, making redelivery safe). The
  // on-screen optimistic copy is added separately via addOptimisticMessage
  // (kept durable by the persisted pendingMessages map) and pruned once the
  // server echoes it back. Fire-and-forget — status is read back from the
  // synced pending_messages row, not a return value. Args mirror the server
  // handler: [conversation_id, content, image_storage_ids, client_id].
  retryPendingMessage: asyncAction(function (
    this: Draft,
    convId: string,
    ref: { messageId?: string; clientId?: string; force?: boolean },
  ) {
    // A retry ends the hold: the card stops saying "held" on the press.
    const status = (this as any).pendingMessageStatus?.[convId];
    for (const row of [status, ...(status?.inflight ?? [])]) {
      if (
        !row ||
        !(
          (ref.messageId && row.message_id === ref.messageId) ||
          (ref.clientId && row.client_id === ref.clientId)
        )
      )
        continue;
      delete row.hold_reason;
      delete row.hold_screen;
    }
  }),

  // Drop the optimistic bubble (and the conversation's pending-status row if
  // it is this message) so Cancel is instant, then dispatch the same identity
  // retry uses. The server marks the row cancelled; the healer never revives it.
  cancelPendingMessage: asyncAction(function (
    this: Draft,
    convId: string,
    ref: { messageId?: string; clientId?: string },
  ) {
    const pending = this.pendingMessages[convId];
    if (pending) {
      const kept = pending.filter((m) => {
        if (
          ref.clientId &&
          (m._clientId === ref.clientId || m._id === ref.clientId)
        )
          return false;
        if (
          ref.messageId &&
          (m._id === ref.messageId ||
            m._id === `serverpending_${ref.messageId}`)
        )
          return false;
        return true;
      });
      if (kept.length !== pending.length) {
        if (kept.length === 0) delete this.pendingMessages[convId];
        else this.pendingMessages[convId] = kept;
      }
    }
    const status = (this as any).pendingMessageStatus?.[convId];
    if (
      status &&
      ((ref.messageId && status.message_id === ref.messageId) ||
        (ref.clientId && status.client_id === ref.clientId))
    ) {
      delete (this as any).pendingMessageStatus[convId];
    }
  }),

  // A shared session's queue (pendingMessageStatus.inflight, every sender's
  // waiting rows in queue order), steered by anyone who may send into it.
  // The draft moves or folds the rows at once; the server's next push of
  // getConversationPendingMessage is the same order (lib/sessionQueue).
  // "Queue for later" (⌘↵): a row held on the server for the end of the
  // agent's turn, in the session's shared queue for everyone in it. The
  // server releases the row when the turn ends
  // (managedSessions.applyAgentStatus), or now via releaseQueued.
  queueMessage: action(function (
    this: Draft,
    convId: string,
    content: string,
    clientId: string,
    _typed?: string,
  ) {
    draftQueuedRow(this, convId, content, clientId);
  }),

  releaseQueued: action(function (this: Draft, convId: string) {
    const row = (this as any).pendingMessageStatus?.[convId];
    for (const r of row?.inflight ?? [])
      if (r.status === "held" && r.queued) r.status = "pending";
  }),

  // pendingMessageStatus holds no lock to roll back, so a refused release
  // from any caller (the button, an outbox replay) lands here.
  rollbackRelease: sync(function (this: Draft, convId: string) {
    rehold((this as any).pendingMessageStatus?.[convId]?.inflight);
  }),

  reorderQueued: action(function (
    this: Draft,
    convId: string,
    messageId: string,
    beforeId: string | null,
  ) {
    const row = (this as any).pendingMessageStatus?.[convId];
    if (row?.inflight)
      row.inflight = reorderQueueRows(row.inflight, messageId, beforeId);
  }),

  mergeQueued: action(function (
    this: Draft,
    convId: string,
    messageId: string,
    intoId: string,
  ) {
    const row = (this as any).pendingMessageStatus?.[convId];
    if (row?.inflight)
      row.inflight = mergeQueueRows(row.inflight, messageId, intoId);
  }),

  sendMessage: action(function (
    this: Draft,
    _convId: string,
    _content: string,
    _imageIds?: string[],
    _clientId?: string,
    _quoteIds?: string[],
    _typed?: string,
    observeTurn?: boolean,
  ) {
    clearSessionSnoozeInDraft(this, _convId);
    notePendingMessageSendRequested(_clientId);
    // A message into a session that is asking you something IS the answer —
    // a poll payload always, free text when the row says awaiting_input. Mark
    // the question resolved locally in the same commit so every question
    // surface (queue, rail section, badge) drops it before the server's
    // awaiting_input/permission_blocked truth round-trips. The mark expires
    // once the agent speaks again (lib/decisionQueue.questionResolvedLocally);
    // +1 covers this message's own echo.
    const row = this.sessions[_convId];
    const isPollAnswer =
      _content.startsWith("{") && _content.includes("__cc_poll");
    if (row && (isPollAnswer || row.awaiting_input)) {
      this.questionResolutions[_convId] = {
        at: Date.now(),
        message_count: (row.message_count ?? 0) + 1,
      };
    }
    // The pinned thread state is the agent's declaration of who acts next;
    // this message is the human acting, so the pin comes down with it. Here
    // it drops before any round-trip; the conversations row write also rides
    // the generic patch rail as a null tombstone (the same clear the panel's
    // own button makes), and the server's enqueue clears the same fields for
    // every human send that never touches this store (a detached `cast send`,
    // the doc review bar). Written as undefined so the pending lock retires
    // on the server's echo of the absent field. Both rows, since the
    // conversation view reads whichever it has.
    for (const target of [row, this.conversations[_convId]]) {
      if (target && hasThreadState(target))
        Object.assign(target, answeredThreadStateFields());
    }
    const clientId = _clientId?.trim() ? undefined : crypto.randomUUID();
    const turn = this.fencedObservedTurns[_convId];
    if (
      observeTurn &&
      turn?.observed_turn &&
      turn.local_lease_deadline > performance.now()
    )
      return {
        ...(clientId && { clientId }),
        observed_turn: { ...turn.observed_turn },
      };
    if (clientId) return { clientId };
  }),
  sendMessageWhenReady: (
    convId: string,
    content: string,
    imageIds?: string[],
    clientId?: string,
    typed?: string,
  ) => {
    const send = (id: string) =>
      typed
        ? get().sendMessage(id, content, imageIds, clientId, undefined, typed)
        : get().sendMessage(id, content, imageIds, clientId);
    if (isConvexId(convId)) {
      send(convId);
      return;
    }
    void get()
      .awaitConvexId(convId)
      .then(
        (realId: string) => send(realId),
        (error: unknown) => {
          if (!isRefusedDispatchError(error)) return;
          if (clientId) get().markOptimisticAsFailed(convId, clientId);
          console.error("[store] send into an uncreated session failed", error);
        },
      );
  },
  resumeSession: (convId: string) => get().convCommand(convId, "resumeSession"),
  // The press time rides along so the daemon can tell an Escape aimed at the
  // previous turn from one for the turn a queued message started after it.
  // The request id binds the press to a sessionCommands row, which the
  // header reads to say when no daemon took the stop (lib/session-commands).
  sendEscape: (convId: string) =>
    get().convCommand(convId, "sendEscapeToSession", {
      pressed_at: Date.now(),
      request_id: crypto.randomUUID(),
    }),
  // Stop the running turn and deliver this message once it has stopped
  // (conversations.stopAndSendToSession): the press and the queue row in one.
  stopAndSend: (convId: string, content: string, clientId: string) =>
    get().convCommand(convId, "stopAndSendToSession", {
      content,
      client_id: clientId,
      pressed_at: Date.now(),
      request_id: crypto.randomUUID(),
    }),
  // Generic local-first session daemon-command. Routes any api.conversations.*
  // command (kill/restart/repair/reconfigure/rewind/fork/sendKeys/sendEscape)
  // through the single dispatch pipeline instead of a direct useMutation. The
  // server side-effect delegates to the existing mutation, so all its dedup /
  // pending-reset / multi-command logic is preserved (zero duplication). The
  // optional `optimistic` patch updates sessions[convId] synchronously for an
  // instant UI; asyncAction returns the server result (e.g. fork's new id), so
  // callers that await the old mutation are a drop-in swap.
  hibernateSession: asyncAction(function (
    this: Draft,
    requestId: string,
    convId: string,
    _sessionId: string,
    _ownerDeviceId: string,
  ) {
    stampSessionCommand(this, {
      _id: requestId,
      conversation_id: convId,
      command: "hibernate_session",
    });
  }),

  // The row carries where the session is going; the managed session's
  // claude_backend fact says where it runs once the daemon has moved it.
  switchClaudeBackend: asyncAction(function (
    this: Draft,
    requestId: string,
    convId: string,
    backend: "sdk" | "tmux",
    _interrupt?: boolean,
  ) {
    stampSessionCommand(this, {
      _id: requestId,
      conversation_id: convId,
      command: "switch_claude_backend",
      kind: "backend",
      backend,
    });
  }),

  // Kill + resume (or, with repair, the forced rebuild from history). The row
  // binds to the resume command, whose outcome is the restart's; a repair is
  // the restart's escalation, so it keeps the restart's click as started_at.
  restartSession: asyncAction(function (
    this: Draft,
    requestId: string,
    convId: string,
    _ghost?: Record<string, unknown>,
    repair?: boolean,
  ) {
    const prev = Object.values(this.sessionCommands).find(
      (r: any) =>
        r.conversation_id === convId && r.kind === "restart" && !r.confirmed_at,
    );
    stampSessionCommand(this, {
      _id: requestId,
      conversation_id: convId,
      command: "resume_session",
      kind: repair ? "repair" : "restart",
      ...(repair && prev
        ? { started_at: prev.started_at ?? prev.requested_at }
        : {}),
    });
  }),

  // A step of "Rewind to here", run on the session's machine (cli/src/rewindTree.ts).
  rewindFiles: asyncAction(function (
    this: Draft,
    requestId: string,
    convId: string,
    op: RewindFilesOp,
    opts?: { message_ts?: number },
  ) {
    stampSessionCommand(this, {
      _id: requestId,
      conversation_id: convId,
      command: "rewind_files",
      kind: "rewind",
      op,
      ...(opts?.message_ts !== undefined
        ? { message_ts: opts.message_ts }
        : {}),
    });
  }),

  confirmSessionCommand: sync(function (this: Draft, requestId: string) {
    const row = this.sessionCommands[requestId];
    if (row && !row.confirmed_at) row.confirmed_at = Date.now();
  }),

  dismissSessionCommand: sync(function (this: Draft, requestId: string) {
    delete this.sessionCommands[requestId];
  }),

  convCommand: asyncAction(function (
    this: Draft,
    convId: string,
    command: string,
    extraArgs?: Record<string, any>,
    optimistic?: Record<string, any>,
  ) {
    if (command === "reconfigureSession") {
      stageSessionReconfigure(this.sessions[convId], extraArgs);
      return optimistic?.rememberDeviceId;
    }
    if (
      command === "sendEscapeToSession" ||
      command === "stopAndSendToSession"
    ) {
      if (extraArgs?.request_id)
        stampSessionCommand(this, {
          _id: extraArgs.request_id,
          conversation_id: convId,
          command: "escape",
          kind: "interrupt",
        });
      // Stop and send: the message waits in the shared queue until the stop lands.
      if (command === "stopAndSendToSession")
        draftQueuedRow(this, convId, extraArgs!.content, extraArgs!.client_id);
      // The interruption line paints off whichever row the view holds. The
      // sessions row is the inbox's windowed copy and is absent for a subagent
      // or stashed conversation the user is looking at; the conversations row
      // is seeded by the view itself. A press with no line was the bug
      // (2026-09-14), so the line never waits on the sessions row.
      const session = this.sessions[convId];
      const agentType =
        session?.agent_type ?? this.conversations[convId]?.agent_type;
      // The press claims the daemon's own status, the one fact every reader
      // derives the row's state from, so an overlay push cannot put a working
      // status back under it while the stop is in flight.
      if (session) {
        session.agent_status = "idle";
        session.is_idle = true;
      }
      // One line per interruption, not per press. A second Escape on a turn
      // that already ended in "user interrupted" (a server echo or the line
      // this window painted moments ago) still reaches the daemon, which
      // judges it, but paints nothing: the conversation already ends there.
      // A cloud agent's mirror is the record of how its turn ended (it says
      // "Cancelled." for a turn the press stopped), and no echo ever settles
      // a line painted here: it would stay even when nothing was running.
      const row = session ?? this.conversations[convId];
      const cloudAgent =
        !!row &&
        !!cloudAgentProviderOfConversation(
          agentType,
          row.session_id,
          row.model,
        );
      if (
        row &&
        !cloudAgent &&
        !isInterruptControlMessage(lastTimelineMessage(this, convId)?.content)
      ) {
        appendOptimisticMessage(
          this,
          convId,
          agentType === "codex"
            ? "<turn_aborted>"
            : "[Request interrupted by user]",
        );
      }
    }
    if (optimistic && this.sessions[convId])
      Object.assign(this.sessions[convId], optimistic);
  }),

  // first_message/first_message_client_id ride the dispatch only: a hosted
  // conversation's start queues its first message server side, matched to
  // the optimistic bubble by its client id.
  createSession: asyncAction(function (
    this: Draft,
    opts: {
      agent_type: string;
      project_path?: string;
      git_root?: string;
      session_id?: string;
      linked_object?: { type: string; id: string };
      model?: string;
      effort?: string;
      isolated?: boolean;
      worktree_name?: string;
      stable_mode?: string;
      stable_exclude?: string[];
      target_device_id?: string;
      cloud_device_id?: string;
      cloud_workspace?: "isolated" | "shared";
      cloud_start_from?: "checkout" | "origin_main";
      agent_definition?: string;
      private?: boolean;
      first_message?: string;
      first_message_client_id?: string;
      project_id?: string;
      project_default?: boolean;
      new_project?: {
        title: string;
        client_key: string;
        description?: string;
        team_id?: string;
      };
    },
  ) {
    const sessionId =
      opts.session_id ||
      Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    if (!opts.session_id) opts.session_id = sessionId;
    const existing = this.sessions[sessionId];
    const linkedObject = opts.linked_object ?? existing?._linkedObject;
    const now = Date.now();
    // model/effort ride the dispatched args (the Convex createSession handler
    // forwards them to the daemon's launch flags) AND get stamped on the local
    // row so the badge keeps the launch picker's choice through the create —
    // opts.model is the contract option key ("opus"), the row wants the full id.
    const normalizedModel = opts.model
      ? opts.agent_type === "claude_code"
        ? `claude-${opts.model}`
        : opts.model
      : existing?.model;
    const nextSession = {
      ...existing,
      _id: sessionId,
      session_id: sessionId,
      title: stubTitle(opts.agent_type, opts.first_message),
      updated_at: now,
      started_at: existing?.started_at ?? now,
      project_path: opts.project_path,
      git_root: opts.git_root,
      agent_type: opts.agent_type,
      message_count: 0,
      is_idle: true,
      has_pending: false,
      last_user_message: null,
      ...(linkedObject ? { _linkedObject: linkedObject } : {}),
      ...(opts.project_id
        ? {
            project_id: opts.project_id,
            ...(opts.project_default ? { _projectDefault: true } : {}),
          }
        : {}),
      // Started as a new project: the session sits in the project's stub (the
      // projects altKey retires it when the server row lands) and is its
      // canonical session from the first paint.
      ...(opts.new_project
        ? { project_id: opts.new_project.client_key, _projectDefault: true }
        : {}),
      ...(normalizedModel ? { model: normalizedModel } : {}),
      ...(opts.effort || existing?.effort
        ? { effort: opts.effort ?? existing?.effort }
        : {}),
      ...(opts.stable_mode || existing?.stable_mode
        ? { stable_mode: opts.stable_mode ?? existing?.stable_mode }
        : {}),
      ...(opts.agent_definition || existing?.agent_definition
        ? {
            agent_definition:
              opts.agent_definition ?? existing?.agent_definition,
          }
        : {}),
      ...(opts.stable_exclude?.length || existing?.stable_exclude?.length
        ? { stable_exclude: opts.stable_exclude ?? existing?.stable_exclude }
        : {}),
      // A cloud session's owner is the host from t=0, so the header names the
      // machine it will run on while the local daemon is still preparing it.
      // The server insert stamps the same pair; placeConversation clears the
      // placement once the host actually has the worktree.
      ...(opts.cloud_device_id
        ? {
            owner_device_id: opts.cloud_device_id,
            cloud_placement: "pending" as const,
            cloud_workspace: opts.cloud_workspace ?? "isolated",
          }
        : {}),
    } as InboxSession;
    nextSession._launchSnapshot = launchSnapshotFromRow(nextSession);
    this.sessions[sessionId] = nextSession;
    const np = opts.new_project;
    const me = String(this.currentUser?._id ?? "");
    if (np && !this.projects[np.client_key] && (np.team_id || me)) {
      this.projects[np.client_key] = {
        _id: np.client_key,
        client_key: np.client_key,
        title: np.title,
        ...(np.description ? { description: np.description } : {}),
        status: "active",
        ...(np.team_id ? { team_id: np.team_id } : {}),
        workspace: np.team_id ? `team:${np.team_id}` : `user:${me}`,
        default_session_id: sessionId,
        created_at: now,
        updated_at: now,
      } as ProjectItem;
    }
  }),

  // Read the CURRENT project + agent off the stub row and create the server
  // session from those. The new-session pickers mutate the stub (updateSessionProject /
  // setConversationAgent), so the row — not the closure captured when the popup
  // opened — is the source of truth; a switch made before the first send must be
  // what we create with. `isolatedWorktreeMode` is the live toggle (global, same
  // value ProjectSwitcher reads), folded in here so "isolated worktree" applies at
  // create — the daemon's start_session makes the git worktree up front. Mirrors
  // ensureSessionCreated's read-fresh logic, but without its pathless guard (the
  // compose popup intentionally allows a project-less stub → the daemon starts in
  // $HOME). Tracking + rekey are done by beginOptimisticSession's fire() (or by
  // ensureSessionCreated), so this only creates.
  //
  // A hosted agent (the Codecast assistant) runs in codecast's backend, so its
  // create carries no project, machine, model or cloud placement: only the
  // stub id and, when the caller has it, the first message, which the server
  // queues in the same transaction (`firstMessage.clientId` is the optimistic
  // bubble's, so the two reconcile).
  createSessionFromStub: (
    stubId: string,
    fallback?: {
      agentType?: string;
      projectPath?: string;
      gitRoot?: string;
      private?: boolean;
      model?: string;
      targetDeviceId?: string;
      firstMessage?: { content: string; clientId: string };
    },
  ) => {
    const s = get();
    const cur = (s.sessions[stubId] || s.conversations[stubId]) as any;
    const agentType =
      cur?.agent_type || fallback?.agentType || defaultAgentType(s);
    if (isHostedAgentType(agentType)) {
      return s.createSession({
        agent_type: agentType,
        session_id: stubId,
        ...(fallback?.firstMessage
          ? {
              first_message: fallback.firstMessage.content,
              first_message_client_id: fallback.firstMessage.clientId,
            }
          : {}),
      });
    }
    const projectPath = cur?.project_path ?? fallback?.projectPath;
    const gitRoot = cur?.git_root ?? fallback?.gitRoot ?? projectPath;
    // Fold in the blank session's chosen model/effort. The launch picker stamps
    // these on the stub row (setConversationModel) with no server round-trip;
    // this is where the choice reaches the daemon's launch flags. The row stores
    // the full model id ("claude-opus-4-8"); the create wants the contract option
    // key ("opus") — findModelOption matches on key. A model left on a different
    // agent's id (after an agent switch) resolves to "default" and is dropped.
    const modelKey = modelOptionKey(cur?.model ?? fallback?.model, agentType);
    // The machine shown in the new-session row, passed through verbatim. This
    // used to be re-checked here and DROPPED when it matched what routing would
    // pick anyway — an optimization that quietly became a bug: the picker's
    // default was decided by `last_seen`, which flips between two idle laptops
    // every ~30s, so a heartbeat landing between the click and the create could
    // discard an explicit pick and hand the choice back to a server-side
    // coin flip. The selection is now deterministic and always stamped, so
    // there is nothing left to second-guess.
    const targetDeviceId = (cur?.target_device_id ??
      fallback?.targetDeviceId) as string | null | undefined;
    // "Run in the cloud" is decided by the machine STAMPED on the stub, never by
    // the store flag (a mirror of the composer's derived mode). A stamped
    // wake-on-use host parks the row unless the folder is one the host already
    // holds (cloudPlacementFor === "native" — ~/work/<repo> and its worktrees),
    // in which case it is a plain start there. The same predicate the composer's
    // reconfigure and the server's start chokepoint apply, so all three agree.
    const roster: MachineCandidate[] = s.machineRoster;
    const stamped = targetDeviceId
      ? roster.find((d: MachineCandidate) => d.device_id === targetDeviceId)
      : undefined;
    const locals = roster.filter((d: MachineCandidate) => !d.is_remote);
    const cloudDevice =
      stamped &&
      wakesOnUse(stamped) &&
      (!projectPath ||
        cloudPlacementFor({
          target: stamped,
          locals,
          paths: [gitRoot || projectPath],
        }) !== "native")
        ? stamped
        : undefined;
    return s.createSession({
      agent_type: agentType,
      project_path: projectPath,
      git_root: gitRoot || undefined,
      session_id: stubId,
      ...(fallback?.private ? { private: true } : {}),
      ...(targetDeviceId ? { target_device_id: targetDeviceId } : {}),
      ...(cur?._linkedObject?.type && cur?._linkedObject?.id
        ? { linked_object: cur._linkedObject }
        : {}),
      // The project the stub was started in (session-projects.md SP1), and
      // whether it is the project's own composer (its canonical session).
      ...(cur?.project_id
        ? {
            project_id: cur.project_id,
            ...(cur._projectDefault ? { project_default: true } : {}),
          }
        : {}),
      ...(cur?._newProject && !cur?.project_id
        ? {
            new_project: newProjectFor(
              s,
              stubId,
              fallback?.firstMessage?.content,
            ),
          }
        : {}),
      ...(modelKey !== "default" ? { model: modelKey } : {}),
      ...(cur?.effort ? { effort: cur.effort } : {}),
      // A cloud session's worktree is made on the HOST, by the daemon that
      // prepares it — so `isolated` (which asks a local daemon to make one
      // here) must not ride along with it. The composer's cloud-mode toggle
      // picks the workspace instead: its own worktree there (isolated, the
      // default) or the host's main checkout (shared).
      // The seed choice rides beside the workspace: a shared checkout is
      // always origin/main, an isolated worktree starts from whatever the
      // composer last picked (the laptop checkout by default).
      ...(cloudDevice
        ? {
            cloud_device_id: cloudDevice.device_id,
            target_device_id: cloudDevice.device_id,
            cloud_workspace: s.cloudSharedCheckout
              ? ("shared" as const)
              : ("isolated" as const),
            cloud_start_from: s.cloudSharedCheckout
              ? ("origin_main" as const)
              : resolveCloudStartFrom(s.clientState.ui),
          }
        : {}),
      ...(s.isolatedWorktreeMode && !cloudDevice ? { isolated: true } : {}),
      // Stable-context prefs stamped on the stub by the new-session context
      // picker (setStableContextPrefs) — same lifecycle as model/effort.
      ...(cur?.stable_mode ? { stable_mode: cur.stable_mode } : {}),
      ...(cur?.stable_exclude?.length
        ? { stable_exclude: cur.stable_exclude }
        : {}),
      ...(cur?.agent_definition
        ? { agent_definition: cur.agent_definition }
        : {}),
    });
  },

  // Optimistic session creation, shared by every new-session entry point (the
  // in-app quick-create, the compose popup, and the New Session modal). Seeds a
  // local conversation under a non-Convex stub id SYNCHRONOUSLY so the caller can
  // navigate to it and render the user's first message as pending with zero
  // network in the critical path, then rekeys stub → real id when `create`
  // resolves. `create` is injected so callers pick the backend (store.createSession
  // for normal sessions, the createQuickSession mutation when isolated/worktree
  // options are needed). The stub uses the same Math.random id scheme as
  // createSession — never 32 chars, so isConvexId() correctly treats it as local.
  beginOptimisticSession: (opts: {
    agentType: string;
    projectPath?: string;
    gitRoot?: string;
    reuse?: boolean;
    deferCreate?: boolean;
    landing?: boolean;
    resumeStubId?: string;
    create: (stubId: string) => Promise<string>;
  }) => {
    const store = get();
    // Only an INCLUDE label chip files new sessions — excluding a label means
    // "hide it", never "file new work there".
    const bucketAtCreate = store.chipFilterExclude
      ? null
      : store.activeBucketFilter;
    // Converge on the existing blank session for this project+agent instead of
    // minting another one — repeated summon/abandon cycles otherwise strand an
    // empty "New Session" row (and a pre-warmed daemon process) per summon.
    if (opts.reuse) {
      const existing = findReusableBlankSession(store as any, opts);
      if (existing) {
        const pendingCreate = store.pendingSessionCreates[existing];
        const ready = pendingCreate ?? Promise.resolve(existing);
        // A reused blank summoned inside a focused bucket files there too —
        // unless it was already filed somewhere by hand.
        const existingAssignment = (
          Object.values(store.bucketAssignments) as BucketAssignmentItem[]
        ).find((row) => row.conversation_id === existing);
        if (bucketAtCreate && !existingAssignment) {
          const existingSession = store.sessions[existing];
          const existingConversation = store.conversations[existing];
          if (existingSession) {
            store.syncRecord("sessions", existing, {
              ...existingSession,
              _postCreateBucketId: bucketAtCreate,
            });
          }
          if (existingConversation) {
            store.syncRecord("conversations", existing, {
              ...existingConversation,
              _postCreateBucketId: bucketAtCreate,
            });
          }
          ready
            .then((id: string) => {
              const real = get().getConvexId(id) ?? id;
              resumePostCreateBucketIntentFor(real, bucketAtCreate);
            })
            .catch(() => {});
        }
        return { stubId: existing, ready, materialize: () => ready };
      }
    }
    const resume =
      opts.resumeStubId &&
      store.sessions[opts.resumeStubId] &&
      !store.pendingSessionCreates[opts.resumeStubId]
        ? opts.resumeStubId
        : null;
    const stubId =
      resume ??
      Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    const now = Date.now();
    if (!resume) {
      store.syncRecord("conversations", stubId, {
        _id: stubId,
        _creationTime: now,
        user_id: "",
        agent_type: opts.agentType,
        session_id: stubId,
        project_path: opts.projectPath,
        git_root: opts.gitRoot,
        started_at: now,
        updated_at: now,
        message_count: 0,
        status: "active",
        title: stubTitle(opts.agentType),
        messages: [],
        ...(bucketAtCreate ? { _postCreateBucketId: bucketAtCreate } : {}),
        ...(opts.landing ? { _landing: true } : {}),
      });
      // Also seed the inbox session row. The conversation page resolves a stub from
      // sessions[id] (local-first, before the server resolver loads), so without this
      // a navigate-to-stub would flash a loading skeleton then "Not Found". This mirrors
      // what store.createSession seeds — callers using the createQuickSession mutation
      // (which doesn't touch the store) rely on it. session_id === stubId so the server
      // resolver (by_session_id) also maps the stub once the create lands.
      store.syncRecord("sessions", stubId, {
        _id: stubId,
        session_id: stubId,
        title: stubTitle(opts.agentType),
        updated_at: now,
        started_at: now,
        project_path: opts.projectPath,
        git_root: opts.gitRoot,
        agent_type: opts.agentType,
        message_count: 0,
        is_idle: true,
        has_pending: false,
        last_user_message: null,
        ...(bucketAtCreate ? { _postCreateBucketId: bucketAtCreate } : {}),
        ...(opts.landing ? { _landing: true } : {}),
      });
    }
    // Capture the focused bucket NOW: a session created while a bucket chip is
    // active belongs to that bucket. Assignment waits for the real id (the
    // server side effect can't act on stubs).
    // The actual server create — fired now, or deferred to materialize(). Wrapped
    // in a once-guard so a deferred stub's create fires exactly once no matter how
    // many times materialize() is called (e.g. typed-then-sent, or both the draft
    // and submit triggers racing).
    let fired = false;
    let readyPromise: Promise<string> | null = null;
    const fire = (): Promise<string> => {
      if (fired) return readyPromise as Promise<string>;
      fired = true;
      const ready = opts.create(stubId).then((convexId: string) => {
        if (convexId) {
          store.resolveSessionId(stubId, convexId);
        }
        return convexId;
      });
      store.trackSessionCreate(stubId, ready);
      // Callers attach their own handling; swallow here so an unobserved create
      // failure doesn't surface as an unhandled rejection.
      ready.catch(() => {});
      readyPromise = ready;
      return ready;
    };
    // Deferred: the stub exists locally but no server conversation is created
    // until materialize() runs. An abandoned (never-materialized) stub carries no
    // pendingSessionCreates entry, so pruneGhostSessions can hard-drop it cleanly.
    const ready = opts.deferCreate ? Promise.resolve(stubId) : fire();
    return { stubId, ready, materialize: fire };
  },

  // Saved views are a server collection now, so they can be shared. All three
  // writes are local-first: the row renders from the draft immediately and the
  // server echo reconciles, superseding the stub via the client_key altKey.
  createSavedView: action(function (
    this: Draft,
    opts: {
      name: string;
      page: "tasks" | "docs" | "plans" | "decisions" | "workspace";
      prefs: any;
      shared?: boolean;
      icon?: string;
      client_key?: string;
      team_id?: string;
    },
  ) {
    // MUTATE opts, don't just return the enriched copy: the dispatch forwards
    // the original args to the server, so anything computed only into the return
    // value never leaves this machine. That is what made shared views invisible
    // to teammates — every row reached the server with no team_id, so the
    // by_team_id query on their side could never find it.
    if (!opts.client_key) {
      opts.client_key = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    }
    const teamId = this.clientState.ui?.active_team_id;
    if (teamId && opts.team_id === undefined) opts.team_id = teamId;
    // Sharing needs a team to share with; without one the row stays personal.
    opts.shared = !!opts.shared && !!opts.team_id;
    const key = opts.client_key;
    const stubId = `temp_view_${key}`;
    this.savedViews[stubId] = {
      _id: stubId,
      client_key: key,
      team_id: opts.team_id,
      name: opts.name,
      page: opts.page,
      prefs: opts.prefs ?? {},
      shared: opts.shared,
      icon: opts.icon,
      is_mine: true,
      created_at: Date.now(),
      updated_at: Date.now(),
    } as SavedViewRow;
    return { ...opts };
  }),

  updateSavedView: action(function (
    this: Draft,
    id: string,
    fields: Record<string, any>,
  ) {
    const row = (this.savedViews as any)[id];
    if (row) Object.assign(row, fields, { updated_at: Date.now() });
  }),

  deleteSavedView: action(function (this: Draft, id: string) {
    delete (this.savedViews as any)[id];
  }),

  setModEnabled: action(function (this: Draft, id: string, enabled: boolean) {
    const row = ((this as any).mods ?? {})[id];
    if (row) Object.assign(row, { enabled, updated_at: Date.now() });
  }),

  setModLocalDevice: action(function (
    this: Draft,
    id: string,
    device: string,
    on: boolean,
  ) {
    const row = ((this as any).mods ?? {})[id];
    if (!row) return;
    const rest = (row.local_off ?? []).filter((d: string) => d !== device);
    row.local_off = on ? rest : [...rest, device];
  }),

  createModObject: action(function (
    this: Draft,
    opts: {
      prefix: string;
      title: string;
      status?: string;
      fields?: Record<string, unknown>;
      body?: string;
      team_id?: string;
      client_key?: string;
    },
  ) {
    // Mutate opts: the dispatch forwards these args, so the client_key and the
    // team must ride to the server, not just the stub (see createSavedView).
    if (!opts.client_key)
      opts.client_key = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const teamId = this.clientState.ui?.active_team_id;
    if (teamId && opts.team_id === undefined) opts.team_id = teamId;
    const userId = String((this as any).currentUser?._id ?? "");
    const stubId = `temp_obj_${opts.client_key}`;
    const coll = ((this as any).modObjects ??= {});
    const now = Date.now();
    coll[stubId] = {
      _id: stubId,
      client_key: opts.client_key,
      user_id: userId,
      team_id: opts.team_id,
      workspace: opts.team_id ? `team:${opts.team_id}` : `user:${userId}`,
      prefix: opts.prefix,
      short_id: `${opts.prefix}-…`,
      title: opts.title,
      status: opts.status,
      fields: opts.fields ?? {},
      body: opts.body,
      created_at: now,
      updated_at: now,
    };
    return { ...opts };
  }),

  updateModObject: action(function (
    this: Draft,
    id: string,
    patch: {
      title?: string;
      status?: string;
      fields?: Record<string, unknown>;
      body?: string;
      archived?: boolean;
    },
  ) {
    const row = ((this as any).modObjects ?? {})[id];
    if (!row) return;
    const { fields, ...rest } = patch;
    Object.assign(row, rest, { updated_at: Date.now() });
    if (fields) row.fields = { ...(row.fields ?? {}), ...fields };
  }),

  // =====================
  // GENERIC SYNC
  // =====================

  // Cross-team mention index — rebuild the slice from the latest server
  // snapshot. Replaces wholesale by design: each `webMentionList` query
  // returns the full set of records the user can see, so swapping the map
  // is both correct and the cheapest way to handle deletions.
  syncMentionIndex: sync(function (
    this: Draft,
    kind: "tasks" | "docs" | "plans",
    items: any[],
  ) {
    if (!items) return;
    const next: Record<string, any> = {};
    for (const it of items) {
      if (it && it._id) next[String(it._id)] = it;
    }
    if (!this.mentionIndex)
      this.mentionIndex = { tasks: {}, docs: {}, plans: {} } as any;
    (this.mentionIndex as any)[kind] = next;
  }),

  // Team activity feed = a liberal, accumulating cache (the read source for the
  // feed, just like store.sessions backs the personal feed). Both the live query
  // (newest page) and "Load more" (older pages) dump here; we overlay by _id so
  // updates and paginated pages merge without ever losing a row, then keep it
  // sorted newest-first. UNBOUNDED on purpose: every row a page ever fetched
  // stays cached. The feed's exhaustiveness rests on this — a cap silently
  // dropped the oldest rows once a deep scroll crossed it, and the catch-up
  // walk (lib/feedCatchup) counts on cached rows below the watermark staying
  // put. sync() = local draft + IDB write, no server dispatch.
  mergeFeedConversations: sync(function (
    this: Draft,
    key: string,
    convs: any[],
  ) {
    const byId = new Map(
      (this.feedConversations[key] ?? []).map((c: any) => [c._id, c]),
    );
    for (const c of convs ?? []) byId.set(c._id, c);
    this.feedConversations[key] = [...byId.values()].sort(
      (a: any, b: any) => (b.updated_at ?? 0) - (a.updated_at ?? 0),
    );
  }),

  // Whether older pages remain for this feed key (persisted so the "Load more"
  // affordance is correct on cold open without first probing the server).
  setFeedHasMore: sync(function (this: Draft, key: string, hasMore: boolean) {
    this.feedHasMore[key] = hasMore;
  }),

  // Server-issued continuation cursor for the next older page (null = the
  // server confirmed true end-of-history). Persisted so pagination resumes
  // exactly where it stopped instead of re-deriving from the oldest cached row.
  setFeedCursor: sync(function (
    this: Draft,
    key: string,
    cursor: string | null,
  ) {
    this.feedCursors[key] = cursor;
  }),

  // Advance the per-workspace incremental-sync watermark. sync() = local draft +
  // IDB write, no server dispatch — this is purely local bookkeeping. `cursor`
  // only ever moves FORWARD (max) so a late/out-of-order delta can't rewind it
  // and cause already-synced rows to be re-fetched; `backfilledAt` is set wholesale.
  recordSyncMeta: sync(function (
    this: Draft,
    key: string,
    patch: {
      cursor?: number;
      backfilledAt?: number;
      resumeCursor?: string | null;
      resumeAt?: number;
      resumeSince?: number;
    },
  ) {
    if (key.startsWith("synclog:"))
      throw new Error("Scope cursors use standalone records");
    const prev = this.syncMeta[key] ?? {};
    const next = { ...prev };
    if (
      typeof patch.cursor === "number" &&
      (prev.cursor === undefined
        ? patch.cursor >= 0
        : patch.cursor > prev.cursor)
    )
      next.cursor = patch.cursor;
    if (typeof patch.backfilledAt === "number")
      next.backfilledAt = patch.backfilledAt;
    // Mid-crawl checkpoint (reconcileCrawl): the continuation cursor of an
    // interrupted backfill, so a reload resumes instead of re-walking from page
    // zero. Unlike `cursor` this may move to any value, and null clears it.
    if ("resumeCursor" in patch) {
      next.resumeCursor = patch.resumeCursor ?? undefined;
      next.resumeAt = patch.resumeCursor == null ? undefined : patch.resumeAt;
      // The bound of the query that cursor belongs to (a bounded crawl).
      next.resumeSince =
        patch.resumeCursor == null ? undefined : patch.resumeSince;
    }
    this.syncMeta[key] = next;
  }),

  // Every incoming apply runs inside a sync transaction, so a burst of feeder
  // pushes costs ONE subscriber visit instead of N (ct-49548). State still
  // commits synchronously; only the notification is folded. A plain function,
  // not an action: the fold has to wrap the inner action's own commit.
  setEvictedCollections: sync(function (this: Draft, keys: string[]) {
    this.evictedCollections = keys;
  }),

  syncTable(field: string, incoming: any, opts?: SyncOpts) {
    syncTransaction(() => {
      const split = DETAIL_SPLITS[field];
      if (split && Array.isArray(incoming)) {
        const out = splitDetailRows(split, incoming, (get() as any)[split.key]);
        if (out.details.length)
          get().applySyncTableRows(split.key, out.details);
        incoming = out.rows;
      }
      get().applySyncTableRows(field, incoming, opts);
      const state = get();
      if (
        desktopPanelKind() === undefined &&
        Array.isArray(incoming) &&
        (opts?.isDelta ?? SYNC_REGISTRY[field]?.isDelta) !== true &&
        state.evictedCollections.includes(field)
      ) {
        state.setEvictedCollections(
          state.evictedCollections.filter((key: string) => key !== field),
        );
        sqliteBackCursor();
      }
      if (isDetailKey(field) && Array.isArray(incoming) && incoming.length)
        evictDetailRows(useInboxStore.getState, field, incoming);
    });
  },

  applySyncTableRows: sync(applyIncomingSyncRows),

  syncRecord(field: string, id: string, record: any) {
    syncTransaction(() => {
      const split = DETAIL_SPLITS[field];
      if (split && record && typeof record === "object") {
        const out = splitDetailRows(split, [record], (get() as any)[split.key]);
        if (out.details.length)
          get().applySyncTableRows(split.key, out.details);
        record = out.rows[0];
      }
      get().applySyncRecordRow(field, id, record);
    });
  },

  applySyncRecordRow: sync(function (
    this: Draft,
    field: string,
    id: string,
    record: any,
  ) {
    if (
      field === "conversations" &&
      record?._id === id &&
      this.pending[`conversations:${id}`]?.value === "access-denied"
    ) {
      delete this.pending[`conversations:${id}`];
      delete this.pending[`sessions:${id}`];
    }
    const { record: protectedRecord, pending: newPending } = applySyncRecord(
      field,
      id,
      record,
      this.pending,
    );
    this.pending = newPending as any;

    const excludeKey = `${field}:${id}`;
    if (this.pending[excludeKey]?.type === "exclude") {
      const revived =
        field === "conversations" &&
        !!this.sessions[id] &&
        this.pending[`sessions:${id}`]?.type !== "exclude";
      if (!revived) return;
      delete this.pending[excludeKey];
    }

    const collection = (this as any)[field];
    if (
      field === "conversations" &&
      protectedRecord?.content_access === "summary"
    ) {
      collection[id] = protectedRecord;
      return;
    }
    const existing = collection?.[id];

    if (existing && protectedRecord) {
      const keys = Object.keys(protectedRecord);
      if (
        keys.length > 0 &&
        keys.every((k) => Object.is(existing[k], protectedRecord[k]))
      ) {
        return;
      }
    }

    if (!collection) {
      (this as any)[field] = { [id]: protectedRecord };
    } else if (!existing) {
      collection[id] = protectedRecord;
    } else {
      for (const key of Object.keys(protectedRecord)) {
        if (!Object.is(existing[key], protectedRecord[key])) {
          existing[key] = protectedRecord[key];
        }
      }
    }
  }),

  clearAssignedPing: sync(function (this: Draft, conversationId: string) {
    const row = this.sessions[conversationId];
    if (row?.assigned_ping) row.assigned_ping = null;
  }),

  syncOverlay: sync(function (
    this: Draft,
    field: string,
    overlayById: Record<string, Record<string, any>>,
  ) {
    const collection = (this as any)[field];
    if (!collection) return;
    // Same single-writer rule as syncTable: fields on the collection's strip
    // list (the sessions projection stamps) never merge onto a row from any
    // channel — the overlay applier routes them into sessionsProjection.
    const strip = SYNC_REGISTRY[field]?.stripFields;
    const stripSet = strip?.length ? new Set(strip) : null;
    for (const id in overlayById) {
      const row = collection[id];
      if (!row) continue;
      const { fields, pending } = applySyncPatch(
        field,
        id,
        overlayById[id],
        [],
        this.pending,
      );
      if (pending !== this.pending) this.pending = pending;
      for (const key in fields) {
        if (stripSet?.has(key)) continue;
        if (!Object.is(row[key], fields[key])) row[key] = fields[key];
      }
      // The overlay carries the facts a send is settled by (updated_at, the
      // status), and a finished conversation may get no base row after it:
      // a send still on its way is read against them here too, or it waits
      // for the minute coverage pass with its row reading as working.
      if (
        field === "sessions" &&
        pendingRowsUnsettled(this.pendingMessages[id])
      ) {
        reconcilePendingSendForSession(
          this.pendingMessages,
          id,
          row,
          this.currentSessionId,
          this.messages[id],
          this,
        );
      }
    }
  }),

  sortedSessions: () => {
    return sortSessions(get().sessions).filter(
      (s: InboxSession) => !s.is_subagent && !s.parent_conversation_id,
    );
  },

  visualOrder: () => computeVisualOrder(get()),
  walkOrder: (walk: InboxWalk) => computeVisualOrder(get(), { walk }),

  // =====================
  // NAVIGATION
  // =====================

  advanceToNext: () => {
    const currentId = get().currentSessionId;
    const idleSessions = get().walkOrder("yourMove");
    const currentIdleIdx = idleSessions.findIndex(
      (s: InboxSession) => s._id === currentId,
    );
    const nextIdle = idleSessions[currentIdleIdx + 1] || idleSessions[0];
    if (nextIdle && nextIdle._id !== currentId) {
      get().setCurrentSession(nextIdle._id);
    }
  },

  navigateUp: () => {
    get().freezeRecentForNav();
    const ordered = get().visualOrder();
    if (ordered.length === 0) return;
    const currentId = get().currentSessionId;
    const idx = ordered.findIndex((s: InboxSession) => s._id === currentId);
    const newIdx = Math.max(idx - 1, 0);
    if (newIdx === idx) return;
    get().navigateToSession(ordered[newIdx]._id);
  },

  navigateDown: () => {
    get().freezeRecentForNav();
    const ordered = get().visualOrder();
    if (ordered.length === 0) return;
    const currentId = get().currentSessionId;
    const idx = ordered.findIndex((s: InboxSession) => s._id === currentId);
    const newIdx = Math.min(idx + 1, ordered.length - 1);
    if (newIdx === idx) return;
    get().navigateToSession(ordered[newIdx]._id);
  },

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

  setCurrentSession: action(function (
    this: Draft,
    id: string,
    source: ViewNavSource = "gesture",
  ) {
    // A Cmd-click on a session row opens it in a background tab / detached
    // window (lib/openIntent) — the visible conversation must not move.
    if (source === "gesture" && divertSessionOpen(id)) return;
    // "adopt" is machine selection (a fallback picking a view because none
    // exists). It is boot-only by policy: never before hydration restored the
    // client's own position, and never once ANY view has been shown this
    // window lifetime — a mid-session adopt is exactly the "random jump".
    if (
      source === "adopt" &&
      (!this.clientStateInitialized || hasViewNavigated())
    ) {
      recordNavEvent({
        field: "currentSessionId",
        from: this.currentSessionId ?? null,
        to: id,
        source,
        blocked: this.clientStateInitialized
          ? "adopt after first view"
          : "adopt before hydration",
      });
      return;
    }
    declareViewNav(source);
    commitCurrentSession(this, id);
  }),

  clearSelection: action(function (this: Draft) {
    setDismissedView(this, null);
  }),

  toggleCollapsedSection: action(function (this: Draft, key: string) {
    this.collapsedSections = {
      ...this.collapsedSections,
      [key]: !this.collapsedSections[key],
    };
  }),

  // Raw set: ephemeral nav bookkeeping — no draft, no persistence, no dispatch.
  setScheduleNavSets: (sets: ScheduleNavSets | null) =>
    set({ scheduleNavSets: sets }),

  // Raw set: ephemeral, like the nav sets above.
  setInboxViewModesShown: (modes: readonly InboxViewMode[] | null) =>
    set({ inboxViewModesShown: modes }),

  // Raw set: one-shot trigger strip request (see the state field's comment).
  setTriggerStripRequest: (req: TriggerStripRequest | null) =>
    set({ triggerStripRequest: req }),

  // Raw set: one-shot composer seed (see the state field's comment).
  setComposerPrefill: (req: { convId: string; text: string } | null) =>
    set({ composerPrefill: req }),

  setViewingDismissedId: action(function (this: Draft, id: string | null) {
    if (id && divertSessionOpen(id)) return;
    setDismissedView(this, id);
  }),

  getCurrentSession: () => {
    const { sessions, currentSessionId } = get();
    if (!currentSessionId) return null;
    return sessions[currentSessionId] ?? null;
  },

  injectSession: action(function (this: Draft, session: InboxSession) {
    // Dismiss/stash are absolute — never altered by viewing. If the injected
    // session arrived hidden, surface it through viewingDismissedId so the user
    // can read it without resurrecting it into the active inbox.
    const merged = seedSessionRow(this, session);
    if (isSessionHidden(merged)) {
      setDismissedView(this, session._id);
    } else {
      declareViewNav("gesture");
      commitCurrentSession(this, session._id);
    }
  }),

  // Put one fetched row in the store without moving the view: a pane showing a
  // session the store did not hold (a teammate's, from a deep link or a pill).
  // Incoming data, so sync() like preloadForkSessions; a row killed locally
  // stays out.
  seedSession: sync(function (this: Draft, session: InboxSession) {
    if (this.pending[`sessions:${session._id}`]?.type === "exclude") return;
    seedSessionRow(this, session);
  }),

  // Seed branch (fork) sessions into the local cache WITHOUT navigating, so a
  // later branch-chip click switches instantly instead of routing through the
  // pendingNavigate → getConversation fetch → injectSession path (the source of
  // the "branch spins forever" hang on a cold cache). Gap-fill only: an existing
  // live row is never downgraded by a thin stub. Authoritative metadata + the
  // message list reconcile via the normal getConversationWithMeta + listMessages
  // subscriptions the moment the branch is actually viewed. sync() (not action())
  // because this is incoming-data seeding, not a user edit — it persists to IDB
  // (branches stay preloaded across reloads) but dispatches nothing to the server.
  preloadForkSessions: sync(function (
    this: Draft,
    forks: ForkChild[],
    forkedFrom?: string,
  ) {
    for (const f of forks) {
      const id = f?._id;
      if (!id || !isConvexId(id)) continue; // skip optimistic/stub ids
      if (this.pending[`sessions:${id}`]?.type === "exclude") continue; // killed locally
      const existing = this.sessions[id];
      if (existing) {
        // Don't clobber live data — but DO heal a row seeded before payloads
        // carried triage state: fill exactly the stamp keys this payload
        // delivers into fields the row never had (undefined = never delivered;
        // an explicit null is a real "not stashed/dismissed" and stays). This
        // is what retires the stampless stubs persisted in old caches.
        for (const k of TRIAGE_STAMP_KEYS) {
          if (f[k] !== undefined && (existing as any)[k] === undefined) {
            (existing as any)[k] = f[k] ?? null;
            if (k === "inbox_pinned_at" && existing.is_pinned === undefined) {
              existing.is_pinned = !!f[k];
            }
          }
        }
        continue;
      }
      if (!this.conversations[id]) this.conversations[id] = { _id: id } as any;
      this.sessions[id] = sessionRowFromSummary({
        ...f,
        forked_from: f.forked_from ?? forkedFrom ?? null,
      });
    }
  }),

  updateSessionProject: action(function (
    this: Draft,
    id: string,
    projectPath: string,
  ) {
    if (this.sessions[id]) {
      this.sessions[id].project_path = projectPath;
      this.sessions[id].git_root = projectPath;
    }
    if (!this.conversations[id]) {
      this.conversations[id] = { _id: id } as any;
    }
    this.conversations[id].project_path = projectPath;
    this.conversations[id].git_root = projectPath;
  }),

  setConversationAgent: action(function (
    this: Draft,
    id: string,
    agentType: string,
  ) {
    // Same as the server patch: an agent flip invalidates the previous
    // agent's model/effort (claude-fable on a Codex session is leftover).
    for (const coll of ["sessions", "conversations"] as const) {
      const row = this[coll][id] as any;
      if (!row) continue;
      row.agent_type = agentType;
      row.model = undefined;
      row.effort = undefined;
    }
    if (this.currentConversation.conversationId === id) {
      this.currentConversation.agentType = agentType;
    }
  }),

  setConversationAgentDefinition: action(function (
    this: Draft,
    id: string,
    name: string | null,
  ) {
    for (const row of [this.sessions[id], this.conversations[id]] as any[]) {
      if (!row) continue;
      row.agent_definition = name ?? undefined;
    }
  }),

  setConversationModel: action(function (
    this: Draft,
    id: string,
    opts: { model?: string | null; effort?: string | null },
  ) {
    for (const row of [this.sessions[id], this.conversations[id]] as any[]) {
      if (!row) continue;
      if (opts.model !== undefined) row.model = opts.model ?? undefined;
      if (opts.effort !== undefined) row.effort = opts.effort ?? undefined;
    }
  }),

  setStableContextPrefs: sync(function (
    this: Draft,
    id: string,
    prefs: { mode?: string | null; exclude?: string[] | null },
  ) {
    for (const row of [this.sessions[id], this.conversations[id]] as any[]) {
      if (!row) continue;
      if (prefs.mode !== undefined) row.stable_mode = prefs.mode ?? undefined;
      if (prefs.exclude !== undefined)
        row.stable_exclude = prefs.exclude?.length ? prefs.exclude : undefined;
    }
  }),

  navigateToSession: action(function (
    this: Draft,
    id: string,
    source: ViewNavSource = "gesture",
  ) {
    // Plain navigation. Forks are first-class conversations — clicking one
    // (in the sidebar, BranchSelector, or a deep link) just sets it as the
    // current conversation. No overlay-on-parent state to keep in sync.
    //
    // Dismiss/stash are absolute: navigation NEVER clears them.
    // Deep-link / URL `?s=` / popstate / palette / desktop window-focus all
    // funnel through here, and silently resurrecting a dismissed session was
    // the long-running "dismiss doesn't stick" bug. A hidden target is
    // shown through `viewingDismissedId` (the same view-only path the inbox
    // sidebar uses when you click a session under "Stashed"/"Dismissed"); only
    // an explicit `restoreSession` or sending a message clears the flags.
    if (source === "gesture" && divertSessionOpen(id)) return;
    declareViewNav(source);
    const session = this.sessions[id];
    if (session) {
      if (isSessionHidden(session)) {
        setDismissedView(this, id);
      } else {
        commitCurrentSession(this, id);
      }
    } else {
      this.pendingNavigateId = id;
      this.viewingDismissedId = null;
    }
  }),

  // The pendingNavigateId channel as one tagged action: target + scroll target
  // set atomically (setting them separately raced the inbox's cache-hit
  // watcher onto the previous conversation). All UI "go to message X in
  // conversation Y" affordances funnel here — raw setState writes to these
  // fields are reverted by the middleware's view guard.
  requestNavigate: action(function (
    this: Draft,
    id: string,
    opts?: {
      scrollToMessageId?: string | null;
      scrollToMessageTimestamp?: number | null;
      highlightQuery?: string | null;
      showMySessions?: boolean;
      source?: ViewNavSource;
    },
  ) {
    if (
      (opts?.source ?? "gesture") === "gesture" &&
      divertSessionOpen(id, { messageId: opts?.scrollToMessageId })
    )
      return;
    declareViewNav(opts?.source ?? "gesture");
    this.pendingNavigateId = id;
    if (opts && "scrollToMessageId" in opts)
      this.pendingScrollToMessageId = opts.scrollToMessageId ?? null;
    if (opts && "scrollToMessageTimestamp" in opts)
      this.pendingScrollToMessageTimestamp =
        opts.scrollToMessageTimestamp ?? null;
    if (opts && "highlightQuery" in opts)
      this.pendingHighlightQuery = opts.highlightQuery ?? null;
    if (opts?.showMySessions === false) this.showMySessions = false;
  }),

  // Public "I am now viewing `id` as the current session" — delegates to the
  // shared recorder so it persists (action() → IDB) and updates the divider
  // anchor. Used by the inbox effect + restore paths; the navigation primitives
  // above already record on their own.
  touchMru: action(function (this: Draft, id: string) {
    recordSessionView(this, id, this.currentSessionId);
  }),

  markKilling: action(function (this: Draft, id: string) {
    let newSessionId = this.currentSessionId;
    if (this.currentSessionId === id) {
      const next = nextSessionPastRemoved(
        computeVisualOrder(this),
        id,
        new Set([id]),
      );
      newSessionId = next?._id ?? null;
    }
    delete this.sessions[id];
    // Killing an already-dismissed session HARD-REMOVES its inbox row, so a
    // sibling window still holding that row would re-put it and the killed card
    // would come back (gestureBridge.ts). Scoped to the session row because
    // that is all this action drops — the conversation stays cached.
    broadcastGesture(
      { kind: "forget", ids: [id], scope: "session-row", ts: Date.now() },
      bridgeUserId(this),
    );
    declareViewNav("gesture");
    this.currentSessionId = newSessionId;
    recordCurrentConversationPointer(this, newSessionId ?? undefined);
    // Same lockstep as commitCurrentSession / hideSessionInDraft: advancing the
    // selection must rewrite the active inbox tab's `?s=`, or the re-assert effect
    // snaps the view back onto the just-removed session.
    syncActiveInboxTabPath(this, newSessionId);
  }),

  // =====================
  // METADATA
  // =====================

  setCurrentConversation: action(function (
    this: Draft,
    ctx: CurrentConversationContext,
  ) {
    this.currentConversation = ctx;
  }),

  setIsolatedWorktreeMode: action(function (this: Draft, val: boolean) {
    this.isolatedWorktreeMode = val;
  }),

  setCloudSessionMode: action(function (this: Draft, val: boolean) {
    this.cloudSessionMode = val;
    // Entering cloud mode starts isolated; leaving it drops the choice. The
    // isolated flag itself is never touched from here.
    this.cloudSharedCheckout = false;
  }),

  setCloudSharedCheckout: action(function (this: Draft, val: boolean) {
    this.cloudSharedCheckout = val;
  }),

  setCloudStartFrom: (val: "checkout" | "origin_main") =>
    get().updateClientUI({ cloud_start_from: val }),

  clearCurrentConversation: action(function (this: Draft) {
    this.currentConversation = {};
  }),

  // =====================
  // DRAFTS
  // =====================

  // A stored draft never holds a credential: IndexedDB, the server's
  // client_state and teammates' presence all read this copy. The composer
  // keeps the real text in its own state until the send's catch
  // (ComposerCatch) settles it. Every caller writes here on a debounce, so
  // the scan never runs per keystroke.
  setDraft: sync(function (
    this: Draft,
    id: string,
    fields: Record<string, any>,
  ) {
    if (typeof fields.draft_message === "string")
      fields = {
        ...fields,
        draft_message: withoutSecrets(fields.draft_message),
      };
    this.drafts[id] = fields;
    if (!this.clientState.drafts) this.clientState.drafts = {};
    this.clientState.drafts[id] = fields;
  }),

  getDraft: (id: string) => {
    return get().drafts[id];
  },

  // Kept-draft marker on the session ROW (see InboxSession._hasDraft). sync():
  // local + IDB only — a deferred stub has no server row to dispatch to.
  // The new-session composer's Project toggle, on the un-created stub.
  setSessionNewProject: sync(function (this: Draft, id: string, on: boolean) {
    const row = this.sessions[id];
    if (!row || isConvexId(id)) return;
    if (on) row._newProject = true;
    else delete row._newProject;
  }),

  setSessionHasDraft: sync(function (this: Draft, id: string, has: boolean) {
    const row = this.sessions[id];
    if (!row) return;
    // Keeping stamps the row, so the newest kept draft is the last one
    // dismissed (findKeptComposeDraft reopens onto it).
    if (has) {
      row._hasDraft = true;
      row.updated_at = Date.now();
    } else delete row._hasDraft;
  }),

  moveDraft: sync(function (this: Draft, fromId: string, toId: string) {
    if (fromId === toId) return;
    const draft =
      this.drafts[fromId] ??
      (this.clientState.drafts?.[fromId] &&
      typeof this.clientState.drafts[fromId] === "object"
        ? (this.clientState.drafts[fromId] as Record<string, any>)
        : undefined);
    if (!draft) return;
    this.drafts[toId] = draft;
    delete this.drafts[fromId];
    if (!this.clientState.drafts) this.clientState.drafts = {};
    this.clientState.drafts[toId] = draft;
    this.clientState.drafts[fromId] = null;
  }),

  clearDraft: sync(function (this: Draft, id: string) {
    dropDraft(this, id);
    // A kept-draft row's whole reason to exist is its draft — clearing the
    // draft (sent or discarded) retires the marker with it.
    if (this.sessions[id]?._hasDraft) delete this.sessions[id]._hasDraft;
  }),

  clearDraftFinal: action(function (this: Draft, id: string) {
    dropDraft(this, id);
    if (this.sessions[id]?._hasDraft) delete this.sessions[id]._hasDraft;
    // The conversation row is a second durable home for the draft (mobile
    // persists straight to conversations.draft_message, and the composer seeds
    // from it via initialDraft). A final clear that leaves it standing lets
    // the row re-seed the composer on the next boot. Only real Convex ids —
    // compose stubs and comment keys have no server row to clear.
    if (/^[a-z0-9]{32}$/.test(id)) {
      if (!this.conversations[id]) this.conversations[id] = { _id: id } as any;
      (this.conversations[id] as any).draft_message = null;
    }
  }),

  // =====================
  // QUEUED MESSAGES
  // =====================
  // The texts a user queued (Ctrl+Enter) while the agent was busy, waiting to
  // auto-send when it next reaches "needs input". Local-first like drafts:
  // sync() writes the IDB-persisted record (no server dispatch), so they
  // survive navigation and reload. The drain that actually sends them lives in
  // MessageInput's idle watcher.

  getQueuedMessages: (id: string) => {
    return get().queuedMessages[id] ?? [];
  },

  setQueuedMessagesFor: sync(function (
    this: Draft,
    id: string,
    list: string[],
  ) {
    const previous = (this.pendingMessages[id] ?? []).filter(
      (message) => message._isLocalQueue,
    );
    const kept = new Set<string>();
    for (const [position, content] of list.entries()) {
      const existing = previous.find(
        (message) => message.content === content && !kept.has(message._id),
      );
      const clientId =
        existing?._id ??
        appendOptimisticMessage(
          this,
          id,
          content,
          undefined,
          undefined,
          holdInNew,
        );
      const row = this.pendingMessages[id].find(
        (message) => message._id === clientId,
      )!;
      row._isLocalQueue = true;
      row._queuePosition = position;
      kept.add(clientId);
    }
    if (this.pendingMessages[id]) {
      this.pendingMessages[id] = this.pendingMessages[id].filter(
        (message) => !message._isLocalQueue || kept.has(message._id),
      );
      if (!this.pendingMessages[id].length) delete this.pendingMessages[id];
    }
    if (list.length) this.queuedMessages[id] = list;
    else delete this.queuedMessages[id];
  }),

  takeQueuedMessage: sync(function (this: Draft, id: string) {
    const content = this.queuedMessages[id]?.[0];
    if (content == null) return;
    let row = this.pendingMessages[id]?.find(
      (message) => message._isLocalQueue && message.content === content,
    );
    if (!row) {
      const clientId = appendOptimisticMessage(
        this,
        id,
        content,
        undefined,
        undefined,
        holdInNew,
      );
      row = this.pendingMessages[id].find(
        (message) => message._id === clientId,
      )!;
    }
    delete row._isLocalQueue;
    delete row._queuePosition;
    row._isOptimistic = true;
    row.timestamp = Date.now();
    row._sentBaselineTs = this.sessions[id]?.updated_at;
    const remaining = this.queuedMessages[id].slice(1);
    if (remaining.length) this.queuedMessages[id] = remaining;
    else delete this.queuedMessages[id];
    return { content, clientId: row._clientId || row._id };
  }),

  // =====================
  // SESSION ID RESOLUTION
  // =====================

  _rekeySession: sync(function (
    this: Draft,
    sessionId: string,
    convexId: string,
  ) {
    rekeyPending(this.pending, sessionId, convexId);
    rekeyId(this, sessionId, convexId);
  }),

  resolveSessionId: (sessionId: string, convexId: string) => {
    const launchReconfigure = pendingLaunchReconfigure(
      get().sessions[sessionId] || get().conversations[sessionId],
    );
    (get() as any)._rekeySession(sessionId, convexId);
    scheduleResolvedSessionContinuations(convexId, launchReconfigure);
  },

  getConvexId: (id: string) => {
    if (isConvexId(id)) return id;
    const sessions = get().sessions as Record<string, InboxSession>;
    const session = Object.values(sessions).find(
      (s) => s.session_id === id || s._id === id,
    );
    return session && isConvexId(session._id) ? session._id : undefined;
  },

  // Render-safe id resolution across the stub→real rekey. resolveSessionId
  // deletes the stub rows in the same transaction it flips the pointers, but
  // views holding the old id (useDeferredValue, stale props, stub URLs) render
  // at least once more with it. A live row under the id wins; otherwise follow
  // the session_id mapping the stub leaves behind. Falls back to the input so
  // genuinely unknown ids keep their existing not-found behavior.
  resolveLiveSessionId: (id: string) => {
    const s = get();
    if (s.conversations[id] || s.sessions[id]) return id;
    return s.getConvexId(id) ?? id;
  },

  trackSessionCreate: (stubId: string, promise: Promise<string>) => {
    set((s: InboxStoreState) => ({
      pendingSessionCreates: { ...s.pendingSessionCreates, [stubId]: promise },
    }));
    const clearTrackedCreate = () => {
      set((s: InboxStoreState) => {
        if (!s.pendingSessionCreates[stubId]) return s;
        const { [stubId]: _, ...rest } = s.pendingSessionCreates;
        return { pendingSessionCreates: rest };
      });
    };
    // A bare finally() creates a second promise that rejects with the original
    // error. Nobody observes that child, so an honestly parked create still
    // surfaced as an unhandled rejection even when every caller caught `promise`.
    void promise.then(clearTrackedCreate, clearTrackedCreate);
  },

  awaitSessionCreate: (stubId: string) => {
    return get().pendingSessionCreates[stubId];
  },

  awaitConvexId: async (id: string): Promise<string> => {
    const resolved = get().getConvexId(id);
    if (resolved) {
      await awaitResolvedSessionPreparation(resolved);
      return resolved;
    }
    // Prefer the in-flight createSession promise — deterministic and surfaces
    // the real dispatch error if the server rejects. Polling is the fallback
    // for cases where the promise was lost (e.g. reload mid-flight) or the
    // rekey arrives via listInboxSessions altKey sync instead of the dispatch.
    let inFlight = get().awaitSessionCreate(id);
    // SELF-HEAL a stranded stub: no real id and no create in flight means the
    // original createSession was given up (outbox cap) or lost to a reload, so
    // the conversation was never created server-side and the poll below would
    // dead-end at "Session not yet created" forever — the stuck-send symptom.
    // Re-issue the create from the stub's own row; the server is idempotent on
    // (user, session_id), so this revives the original or mints a fresh one and
    // the altKey supersede rekeys the stub either way.
    if (
      !inFlight &&
      !isConvexId(id) &&
      (get().sessions[id] || get().conversations[id])
    ) {
      inFlight = get().ensureSessionCreated(id);
    }
    let parkedCreateError: unknown = null;
    if (inFlight) {
      let createError: unknown = null;
      try {
        const convexId = await awaitTrackedSessionCreateResult(inFlight);
        if (convexId) {
          await awaitResolvedSessionPreparation(convexId);
          return convexId;
        }
      } catch (e) {
        if (isParkedDispatchError(e)) parkedCreateError = e;
        else createError = e;
      }
      const r2 = get().getConvexId(id);
      if (r2) {
        await awaitResolvedSessionPreparation(r2);
        return r2;
      }
      if (createError)
        throw createError instanceof Error
          ? createError
          : new Error(String(createError));
      // A parked create is already durable and can rekey through the live
      // by_session_id result independently of its rejected in-memory promise.
      // Keep polling below instead of declaring the optimistic first send
      // failed before that resolver has a chance to land.
    }
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const r = get().getConvexId(id);
      if (r) {
        await awaitResolvedSessionPreparation(r);
        return r;
      }
    }
    if (parkedCreateError) throw parkedCreateError;
    throw new Error("Session not yet created on server");
  },

  // Re-create a stub whose original createSession was given up, using the
  // fields the stub row already carries (project/agent ride along so the
  // daemon spawns in the right place). Idempotent against an in-flight create
  // (returns it) and against an already-rekeyed stub (returns the real id).
  // The server dedupes on (user, session_id), so re-issuing is safe even if the
  // original create actually did land — it just resolves to the same row.
  ensureSessionCreated: (id: string): Promise<string> => {
    const s = get();
    const real = s.getConvexId(id);
    if (real && isConvexId(real)) return Promise.resolve(real);
    const existing = s.pendingSessionCreates[id];
    if (existing) return existing;
    const stub = (s.sessions[id] || s.conversations[id]) as any;
    if (!stub || isConvexId(id)) return Promise.resolve(id);
    // A FORK stub must never be revived as a plain create: that silently
    // converts "fork with history" into a blank session that merely inherits
    // the parent's project path — the daemon then spawns a context-less agent
    // and the fork lineage is gone for good. Re-issue forkFromMessage instead;
    // it's idempotent on session_id, so if the original create actually landed
    // this resolves to the existing fork row.
    if (stub.forked_from) {
      const parentId =
        s.getConvexId(String(stub.forked_from)) ?? String(stub.forked_from);
      if (!isConvexId(parentId)) {
        return Promise.reject(
          new Error("Fork parent unknown — fork again from the parent thread"),
        );
      }
      const ready = s
        .convCommand(parentId, "forkFromMessage", {
          ...(stub._forkTargetAgentType
            ? { target_agent_type: stub._forkTargetAgentType }
            : stub.parent_message_uuid &&
                stub.parent_message_uuid !== "agent-switch"
              ? { message_uuid: stub.parent_message_uuid }
              : {}),
          session_id: id,
        })
        .then((result: any) => {
          const convexId = result?.conversation_id;
          if (convexId && isConvexId(convexId))
            get().resolveForkSessionId(id, convexId);
          return (
            get().getConvexId(id) ?? (isConvexId(convexId) ? convexId : id)
          );
        });
      s.trackSessionCreate(id, ready);
      ready.catch(() => {});
      return ready;
    }
    // Refuse to re-create a PATHLESS stub. The server would create it and ask
    // the daemon to start_session with no cwd, which falls back to spawning in
    // $HOME (daemon start fallback) — an agent running silently outside any
    // checkout, worse than the honest "not created yet" failure this replaces.
    // The rare source is a project-less doc's "new agent" (≈30/6095 docs). The
    // caller (composer) can catch this and route to the project picker; once a
    // path is set (updateSessionProject) the retry re-creates normally. The
    // automatic heal-on-load already filters pathless stubs out, so this only
    // gates the user-triggered awaitConvexId retry.
    // A hosted assistant conversation has no folder by design.
    if (
      !stub.project_path &&
      !stub.git_root &&
      !isHostedAgentType(stub.agent_type)
    ) {
      return Promise.reject(
        new Error("Pick a folder for this session before sending"),
      );
    }
    // Route through createSessionFromStub (not a bare createSession) so the live
    // project/agent + isolated-worktree mode are sourced identically to the
    // compose popup's materialize — one create-payload builder, two callers.
    const ready = s.createSessionFromStub(id).then((convexId: string) => {
      // createSession returns the server conversation id; rekey explicitly so
      // we don't wait on the listInboxSessions altKey sync. Falls back to the
      // session_id mapping if the dispatch result was empty.
      if (convexId && isConvexId(convexId))
        get().resolveSessionId(id, convexId);
      return get().getConvexId(id) ?? (isConvexId(convexId) ? convexId : id);
    });
    s.trackSessionCreate(id, ready);
    ready.catch(() => {});
    return ready;
  },

  // Heal a stranded stub the user TYPED INTO: re-create it, then re-send the
  // messages they queued while it had no server conversation. rekeyId moved
  // pendingMessages[stub] → pendingMessages[real]; sendMessage is durable and
  // dedups on client_id, so replaying is idempotent against any later echo.
  // Image-only messages whose uploads never resolved are skipped (nothing real
  // to send). Returns the real id, or null when the create still hasn't landed
  // (offline/daemon down) — the next sweep retries.
  healStrandedStub: async (stubId: string): Promise<string | null> => {
    let realId: string;
    try {
      realId = await get().ensureSessionCreated(stubId);
    } catch (err) {
      // A stranded new session whose re-create failed: its first message is
      // still only local, so this is the moment that message gets lost.
      console.error(`[stub-heal] re-create failed for ${stubId}`, err);
      captureError(err instanceof Error ? err : new Error(String(err)), {
        source: "stub-heal",
        stubId,
      });
      return null;
    }
    if (!isConvexId(realId)) return null;
    const pending = get().pendingMessages[realId] || [];
    for (const m of pending as any[]) {
      if (
        m._isLocalQueue ||
        m._isSettled ||
        m.images?.some((image: any) => image.uploading)
      )
        continue;
      // Prefer the recorded dispatch bytes (see redrivePendingMessagesFor) —
      // a row that already sent once must replay identically to dedupe.
      const content = m._dispatchContent || m.content || "";
      const storageIds = (m.images || [])
        .map((im: any) => im.storage_id)
        .filter((sid: any): sid is string => typeof sid === "string");
      if (!content.trim() && storageIds.length === 0) continue;
      get().sendMessage(
        realId,
        content,
        storageIds.length ? storageIds : undefined,
        m._clientId || m._id,
      );
    }
    return realId;
  },

  redrivePendingMessages: async () => {
    const userId = get().currentUser?._id;
    for (const [convId, messages] of Object.entries(get().pendingMessages) as [
      string,
      Message[],
    ][]) {
      if (!isConvexId(convId)) continue;
      for (const message of messages) {
        if (message._isFailed || message._isSettled || message._isLocalQueue)
          continue;
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        const state = get();
        if (state.currentUser?._id !== userId) return;
        const latest = state.pendingMessages[convId]?.find(
          (m: Message) => m._id === message._id,
        );
        if (latest) redrivePendingMessagesFor(convId, [latest]);
      }
    }
  },

  resumePostCreateSessionIntents: () => {
    const state = get();
    const ids = new Set([
      ...Object.keys(state.sessions),
      ...Object.keys(state.conversations),
    ]);
    for (const id of ids) {
      if (isConvexId(id)) resumePostCreateBucketIntentFor(id);
    }
  },

  // =====================
  // FORK NAVIGATION
  // =====================
  // Forks are first-class conversations. The only state we track is the
  // optimistic fork-children list (so the UI can show a freshly created
  // fork before the server confirms its convex id).

  addOptimisticFork: (fork: ForkChild) => {
    set((s: InboxStoreState) => ({
      optimisticForkChildren: [...s.optimisticForkChildren, fork],
    }));
  },

  pruneOptimisticForks: (serverIds: Set<string>) => {
    const current = get().optimisticForkChildren;
    const filtered = current.filter((f: ForkChild) => !serverIds.has(f._id));
    if (filtered.length === current.length) return;
    set({ optimisticForkChildren: filtered });
  },

  resolveForkSessionId: (sessionId: string, convexId: string) => {
    if (sessionId === convexId) return;
    // Full stub→real rekey (sessions, conversations, messages, drafts, pending,
    // currentSessionId, optimistic fork chips, …) — the fork stub is navigated
    // to immediately, so every pointer the new-session stub convention moves
    // must move here too. rekeyId owns the whole set, including
    // optimisticForkChildren (shared with the altKey-supersede path).
    (get() as any)._rekeySession(sessionId, convexId);
  },

  discardForkStub: sync(function (
    this: Draft,
    stubId: string,
    parentId?: string,
  ) {
    delete this.sessions[stubId];
    delete this.conversations[stubId];
    dropCachedMessages(this, stubId);
    delete this.pendingMessages[stubId];
    delete this.drafts[stubId];
    for (const [key, row] of Object.entries(this.bucketAssignments) as Array<
      [string, BucketAssignmentItem]
    >) {
      if (row.conversation_id === stubId) delete this.bucketAssignments[key];
    }
    this.optimisticForkChildren = this.optimisticForkChildren.filter(
      (f: ForkChild) => f._id !== stubId,
    );
    if (this.currentSessionId === stubId) {
      // Follow the discarded stub to its parent; with no parent the view goes
      // EMPTY (null), never to some other session — the inbox's adopt fallback
      // is boot-only, so a background discard can't teleport the user.
      declareViewNav("rekey");
      this.currentSessionId = parentId ?? null;
      recordCurrentConversationPointer(this, parentId);
    }
  }),

  // =====================
  // TASK / DOC STATE
  // =====================

  setSyncLogLag: (scope: string, lag: number) => {
    const cur = useInboxStore.getState().syncLogLag;
    if (scope in cur && cur[scope] === lag) return;
    set((s: any) => ({ syncLogLag: { ...s.syncLogLag, [scope]: lag } }));
  },

  setLiveLoading: (scope: string, loading: boolean) => {
    // No-op guard: the sync hooks re-assert their status on effect re-runs
    // (reconnects, workspace flicker), and each unconditional write was a fresh
    // liveLoading identity waking every subscriber. First write for a scope
    // always lands (the chip lists scopes from these keys).
    const cur = useInboxStore.getState().liveLoading;
    if (scope in cur && cur[scope] === loading) return;
    set((s: any) => ({
      liveLoading: { ...s.liveLoading, [scope]: loading },
    }));
  },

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

  // One-time repair. A short-lived build pruned savedViews with
  // pruneAbsentScope, which writes a DURABLE exclude tombstone for every row
  // absent from a push — and webList is legitimately empty for a beat while auth
  // settles. Any client that ran it has views permanently hidden from its own
  // rail while they sit healthy on the server. Nothing else ever tombstones this
  // table (it syncs as a plain replace), so clearing them all is safe and this
  // becomes a no-op for everyone else.
  // The same repair for signals: a short-lived dev build pruned them with
  // pruneAbsentScope too, and nothing else tombstones that table.
  // And for sessionDecisions: a queue answer that wrongly left out open line
  // cards pruned them for good before a prune's exclude yielded to a later
  // push (useSyncSessionDecisions).
  clearTombstones: sync(function (
    this: Draft,
    table: "savedViews" | "signals" | "sessionDecisions",
  ) {
    for (const key of Object.keys(this.pending)) {
      if (key.startsWith(`${table}:`)) delete (this.pending as any)[key];
    }
  }),

  requestNavPromptIndex: action(function (
    this: Draft,
    _conversationId: string,
    _shareToken?: string,
  ) {}),
  checkReplayCaptureLength: action(function (
    this: Draft,
    _replayId: string,
  ) {}),
  publishToDirectory: asyncAction(function (
    this: Draft,
    _opts: Record<string, any>,
  ) {}),

  // The server folds shepherd_state from these and keeps enabled off for a
  // closed pull request; the paint follows the same rule.
  setPrShepherd: action(function (
    this: Draft,
    prId: string,
    conversationId: string | undefined,
    enabled: boolean,
  ) {
    const row = (this as any).pullRequests?.[prId];
    if (!row) return;
    row.shepherd_enabled = enabled && row.state === "open";
    if (conversationId) row.shepherd_conversation_id = conversationId;
  }),

  _handleReceiptAcknowledgement: sync(function (
    this: Draft,
    actionName: string,
    continuation: DurableCreateContinuation,
    serverResult: any,
    _commandId: string,
  ) {
    const seedTarget = {
      createDoc: "docs",
      createPlan: "plans",
      createProject: "projects",
    } as const;
    if (
      actionName === "createProject" &&
      continuation.kind === "attachToInitiative"
    ) {
      acknowledgeCreateProjectAttachDraft(this, serverResult?.row);
      return;
    }
    if (actionName in seedTarget) {
      // The receipt carries the inserted row. Seed the collection so the detail
      // page (which paints from the store) has its row before the view moves;
      // the list feed's echo reconciles the same key.
      const row = serverResult?.row;
      const collection = (this as any)[
        seedTarget[actionName as keyof typeof seedTarget]
      ];
      if (
        continuation.kind === "navigate" &&
        row &&
        typeof row._id === "string" &&
        collection &&
        !collection[row._id]
      ) {
        collection[row._id] = row;
      }
      return;
    }
    if (
      actionName !== "createBucket" ||
      continuation.kind !== "assignBucket" ||
      typeof serverResult?.bucketId !== "string"
    ) {
      return;
    }

    // The server applies this filing in the same transaction as the create
    // receipt. Mirror that acknowledged state locally without dispatching a
    // second command. Replaying after a crash updates the same per-conversation
    // row, so effect-before-outbox-cleanup stays idempotent.
    for (const conversationId of continuation.conversationIds) {
      if (!isConvexId(conversationId)) continue;
      const existing = (
        Object.values(this.bucketAssignments) as BucketAssignmentItem[]
      ).find((row) => row.conversation_id === conversationId);
      if (existing) {
        existing.bucket_id = serverResult.bucketId;
        existing.updated_at = Date.now();
      } else {
        const stubId = `bucketassign-${conversationId}`;
        this.bucketAssignments[stubId] = {
          _id: stubId,
          conversation_id: conversationId,
          bucket_id: serverResult.bucketId,
          updated_at: Date.now(),
        };
      }
    }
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
      const stubId = localResult.stubId;
      if (typeof stubId !== "string") return false;
      for (const assignment of localResult.deferredAssignments ?? []) {
        const conversationId =
          get().getConvexId(assignment.conversationId) ??
          assignment.conversationId;
        const current = (
          Object.values(this.bucketAssignments) as BucketAssignmentItem[]
        ).find((row) => row.conversation_id === conversationId);
        if (current?.bucket_id === stubId) {
          assignSessionBucketDraft(
            this,
            conversationId,
            assignment.previous?.bucketId ?? null,
            true,
          );
          setTimeout(() => resumePostCreateBucketIntentFor(conversationId), 0);
        }
      }
      delete this.buckets[stubId];
      delete this.pending[`buckets:${stubId}`];
      for (const [key, entry] of Object.entries(this.pending)) {
        if (
          entry.type === "field" &&
          entry.value === stubId &&
          (key.endsWith(":bucket_id") || key.endsWith(":_postCreateBucketId"))
        ) {
          delete this.pending[key];
        }
      }
      return [
        "buckets",
        "bucketAssignments",
        "sessions",
        "conversations",
        "pending",
      ];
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

    if (actionName === "updateBucket") {
      const bucketId = localResult.bucketId;
      const fields = localResult.fields;
      const previous = localResult.previous;
      const bucket =
        typeof bucketId === "string" ? (this.buckets[bucketId] as any) : null;
      if (!bucket || !fields || !previous) return false;
      for (const [field, optimisticValue] of Object.entries(fields)) {
        const normalizedOptimistic =
          optimisticValue === null ? undefined : optimisticValue;
        // A later edit wins; rollback only the exact rejected value.
        if (bucket[field] !== normalizedOptimistic) continue;
        const prior = previous[field];
        if (prior === undefined) delete bucket[field];
        else bucket[field] = prior;
        delete this.pending[`buckets:${bucketId}:${field}`];
      }
      return ["buckets", "pending"];
    }

    if (actionName === "assignSessionToBucket") {
      const conversationId = localResult.conversationId;
      const requestedBucketId = localResult.bucketId ?? null;
      const optimisticRowId = localResult.optimisticRowId;
      if (
        typeof conversationId !== "string" ||
        typeof optimisticRowId !== "string"
      ) {
        return false;
      }
      const found = Object.entries(this.bucketAssignments).find(
        ([, row]) => (row as any)?.conversation_id === conversationId,
      );
      const current = found?.[1] as any;
      if ((current?.bucket_id ?? null) !== requestedBucketId) {
        return ["bucketAssignments", "pending"];
      }
      const previous = localResult.previous;
      if (previous && typeof previous.rowId === "string") {
        const rowId = found?.[0] ?? previous.rowId;
        if (current) {
          current.bucket_id = previous.bucketId ?? undefined;
          current.updated_at = previous.updatedAt;
        }
        delete this.pending[`bucketAssignments:${rowId}:bucket_id`];
      } else if (found) {
        delete this.bucketAssignments[found[0]];
        delete this.pending[`bucketAssignments:${found[0]}`];
      }
      delete this.pending[`bucketAssignments:${optimisticRowId}:bucket_id`];
      return ["bucketAssignments", "pending"];
    }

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

  // =====================
  // MESSAGE QUEUE
  // =====================

  sessionsWithQueuedMessages: new Set<string>(),
  blockedReviveRequestedAt: {},
  setSessionHasQueuedMessages: (sessionId: string, hasQueued: boolean) => {
    const prev = get().sessionsWithQueuedMessages;
    // No-op bail: this fires on every queue poll and message push; a fresh Set
    // with the same members woke the inbox panel 16× per session switch.
    if (prev.has(sessionId) === hasQueued) return;
    const next = new Set(prev);
    if (hasQueued) next.add(sessionId);
    else next.delete(sessionId);
    set({ sessionsWithQueuedMessages: next });
  },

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
  // SELECTORS
  // =====================

  getSession: (id: string) => {
    return get().sessions[id];
  },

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
