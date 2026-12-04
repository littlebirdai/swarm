import { getClientHooksRuntime } from "@codecast/client-hooks/runtime";
import {
  detailAccountIsCurrent,
  detailReadIsCurrent,
  detailReadPosition,
  fetchFreshDocDetail,
  invalidateDetailReads,
  reportDetailInvalidation,
} from "../store/doc-detail-cache";
// The store's server dispatch binding and its failure handler, outside React.
//
// useEnsureDispatch wires these into the live store through a Convex
// useMutation; the multiplayer simulator (docs/architecture/multiplayer-sim-harness.md)
// wires the same two functions to a simulated client. One copy of the ack
// protocol and of the failure rules, whoever transports the call.
import {
  CommandReceiptRejectedError,
  StaleDispatchBindingError,
  type DispatchFn,
} from "@platform/engine";
import { getStorePersistence } from "@codecast/client-store/store-persistence";
import { stampDeliveryReceipts } from "./syncDeliveryReceipts";
import { toast } from "sonner";
import { humanizeConvexError } from "@codecast/convex-errors/convexErrors";
import {
  isChatRoomRefusal,
  useInboxStore,
  type InboxStoreState,
} from "../store/inboxStore";
import { isPermanentDispatchError } from "../store/mutativeMiddleware";
import { dropRejectedOrgIntent } from "../store/orgSlice";
import { offerRollbackToHost } from "../store/sync-replication";
import {
  recordSessionCommandDispatchError,
  SESSION_COMMAND_ACTIONS,
} from "./session-commands";
import {
  recordCarefulMoveGesture,
  settleCarefulMoveRequest,
} from "./careful-move-requests";
import { deadRecordingPress } from "./calls/recordingPress";
import { storableActionArgs } from "./tab-safe-path";
import { getWriteLog, recordWrite } from "../store/writeLog";
import { captureError } from "@codecast/analytics/track";
import { featureOffMessage } from "@platform/flags";
import { TEAM_FEATURE_CATALOG } from "./teamFeatureRule";

/** The args of one `dispatch:dispatch` mutation call. */
export type DispatchCallArgs = {
  action: string;
  args: any;
  patches?: any;
  result?: any;
  ack_positions?: true;
  outbox?: { id: string; owner: string; age_ms: number };
};

/**
 * The sync-log ack opt-in latch. It flips false the first time the server
 * rejects the ack_positions arg (see the fallback in makeDispatchBinding), and
 * stays false for every binding that shares the object.
 */
export type DispatchAckState = {
  ackFlagSupported: boolean;
  retryOutboxAfter: number;
};

export function newDispatchAckState(): DispatchAckState {
  return { ackFlagSupported: true, retryOutboxAfter: 0 };
}

function clearUnchangedDocExclude(
  id: string,
  entry: InboxStoreState["pending"][string] | undefined,
): void {
  const store = useInboxStore.getState();
  if (entry?.type === "exclude" && store.pending[`docs:${id}`] === entry)
    store.clearFeedExcludes("docs", [id]);
}

/**
 * The function `_setDispatch` takes: sends one dispatch through `call` (the
 * `dispatch:dispatch` mutation) and unwraps the sync-log ack envelope.
 */
export function makeDispatchBinding(
  call: (args: DispatchCallArgs) => Promise<any>,
  state: DispatchAckState = newDispatchAckState(),
): DispatchFn {
  return (action, raw, patches, result, _commandId, meta) => {
    // The lock ids the send planted: its acknowledgement is stamped on exactly those.
    const lockIds = meta?.locks
      ? new Set(meta.locks.map((l) => l.lock))
      : undefined;
    // A tab address leaves the browser in its storable form, as the outbox row keeps it (lib/tabSafePath).
    const stored = storableActionArgs(action, raw);
    const args =
      action === "sendMessage" &&
      typeof result?.clientId === "string" &&
      !stored[3]?.trim()
        ? [
            stored[0],
            stored[1],
            stored[2] ?? null,
            result.clientId,
            ...stored.slice(4),
          ]
        : stored;
    // A Record or Stop press that is no longer a moment never leaves the
    // browser: refused here as final, so the outbox drops it instead of
    // delivering it into a room nobody is still asking to film.
    const dead = deadRecordingPress(action, args);
    if (dead) return Promise.reject(dead);
    const detailWrite =
      action === "archiveDoc" || action === "restoreArchivedDoc"
        ? detailReadPosition()
        : null;
    const docId = detailWrite && typeof args?.[0] === "string" ? args[0] : null;
    const docExclude =
      action === "restoreArchivedDoc" && docId
        ? useInboxStore.getState().pending[`docs:${docId}`]
        : undefined;
    const detailOwner = detailWrite
      ? (meta?.outbox?.accountId ??
        getStorePersistence().cacheStorage().outboxAccountId())
      : null;
    const dispatchedAt = detailWrite
      ? (meta?.outbox?.queuedAt ?? Date.now())
      : 0;
    const settle = recordWrite(action, args, patches);
    return send(action, args, patches, result, lockIds, meta?.outbox).then(
      (res) => {
        if (
          action === "controlSteerComposer" &&
          args?.[1]?.kind !== "send" &&
          (res?.status === "refused" || res?.status === "stale")
        ) {
          const error = new CommandReceiptRejectedError({
            code: "STEER_CONTROL_REFUSED",
            message: "Control request refused",
          });
          settle({ err: error });
          throw error;
        }
        if (
          action === "changeParticipant" &&
          (res?.status === "stale" ||
            res?.status === "forbidden" ||
            res?.status === "held")
        ) {
          const error = new CommandReceiptRejectedError({
            code: "PARTICIPANT_CHANGE_REFUSED",
            message:
              res.status === "stale"
                ? "The request changed"
                : "Access change refused",
          });
          settle({ err: error });
          throw error;
        }
        if (action === "answerApprovalCard" && typeof args?.[0] === "string") {
          if (res?.status === "refused") {
            const settled = [
              "ALREADY_ANSWERED",
              "DECLINED_BY_POLICY",
              "PROMPT_EXPIRED",
              "STALE_OR_UNAUTHORIZED_PROMPT",
            ].includes(res.code);
            useInboxStore.getState().finishApprovalCard(args[0], settled);
            const error = new CommandReceiptRejectedError({
              code: res.code,
              message: res.message,
            });
            settle({ err: error });
            throw error;
          }
          useInboxStore.getState().finishApprovalCard(args[0], true);
        }
        settle({ ok: true });
        if (
          (action === "cancelSessionMove" ||
            action === "chooseSessionMoveDestination") &&
          typeof args?.[0] === "string"
        )
          settleCarefulMoveRequest(args[0], res);
        if (action === "moveSessionToDevice" && typeof args?.[0] === "string")
          recordCarefulMoveGesture(args[0], res);
        if (lockIds?.size && action === "controlSteerComposer")
          useInboxStore
            .getState()
            .settleCollabCommand(action, args, res, lockIds);
        if (
          detailWrite &&
          detailAccountIsCurrent(detailWrite) &&
          detailOwner ===
            getStorePersistence().cacheStorage().outboxAccountId() &&
          docId
        ) {
          const id = docId;
          if (action === "archiveDoc") {
            if (
              detailReadIsCurrent(id, detailWrite) &&
              !reportDetailInvalidation({ ids: [id], cause: "archive" }) &&
              detailOwner
            )
              return getClientHooksRuntime()
                .removeVerifiedArchivedBody(
                  id,
                  detailOwner,
                  dispatchedAt,
                  detailWrite,
                )
                .catch(() => {})
                .then(() => res);
          } else {
            invalidateDetailReads([id]);
            clearUnchangedDocExclude(id, docExclude);
            const position = detailReadPosition();
            void fetchFreshDocDetail(id)
              .then((detail) => {
                if (detail && detailReadIsCurrent(id, position)) {
                  const { embedding: _embedding, ...row } = detail;
                  useInboxStore.getState().syncRecord("docDetails", id, row);
                }
              })
              .catch(() => {});
          }
        }
        if (
          action === "convCommand" &&
          args?.[1] === "reconfigureSession" &&
          typeof result === "string"
        )
          useInboxStore
            .getState()
            .updateClientUI({ last_picked_device_id: result });
        return res;
      },
      (err) => {
        settle({ err });
        throw err;
      },
    );
  };

  async function send(
    action: string,
    args: any,
    patches: any,
    result: any,
    lockIds?: ReadonlySet<string>,
    outbox?: NonNullable<Parameters<DispatchFn>[5]>["outbox"],
  ): Promise<any> {
    // Sync-log write acks (docs/architecture/sync-log-migration.md D8).
    // The flag is a binding concern added at call time, so outbox rows
    // persisted by older bundles get it on redrive too. The envelope is
    // unwrapped HERE and the store owns the protocol (stampSyncAck);
    // the engine sees the same inner result shape as before.
    const sentAt = Date.now();
    const unwrap = (res: any) => {
      if (res && typeof res === "object" && "__syncAckV1" in res) {
        const move =
          lockIds?.size &&
          action === "convCommand" &&
          args?.[1] === "reconfigureSession"
            ? args[2]
            : undefined;
        const ackFields = move
          ? {
              conversations: {
                [args[0]]: {
                  owner_device_id:
                    move.cloud_device_id ?? move.target_device_id,
                  project_path: move.project_path,
                  git_root: move.git_root ?? move.project_path,
                },
              },
            }
          : patches;
        if (Array.isArray(res.__syncAckV2)) {
          stampDeliveryReceipts(
            useInboxStore.getState(),
            ackFields,
            res.__syncAckV2,
            sentAt,
            lockIds,
          );
        }
        const ack = res.__syncAckV1;
        // Every window stamps its own locks, the host and a follower alike:
        // the follower never stamps a CURSOR (syncMeta replicates from the
        // host, docs/architecture/sync-host.md), and the replicated cursor
        // advancing is what retires its acked locks (syncReplication).
        if (Array.isArray(ack) && ack.length) {
          if (ackFields)
            useInboxStore
              .getState()
              .stampSyncAck(ackFields, ack, sentAt, { lockIds });
        }
        return res.result;
      }
      return res;
    };
    for (;;) {
      if (
        outbox &&
        outbox.accountId !==
          getStorePersistence().cacheStorage().outboxAccountId()
      )
        throw new StaleDispatchBindingError();
      const request: DispatchCallArgs = { action, args, patches, result };
      if (state.ackFlagSupported) request.ack_positions = true;
      if (outbox && performance.now() >= state.retryOutboxAfter) {
        request.outbox = {
          id: `${outbox.queuedAt}:${outbox.id}`,
          owner: outbox.accountId,
          age_ms: outbox.ageMs,
        };
      }
      try {
        const response = await call(request);
        if (
          outbox &&
          outbox.accountId !==
            getStorePersistence().cacheStorage().outboxAccountId()
        )
          throw new StaleDispatchBindingError();
        return unwrap(response);
      } catch (error) {
        const message = String((error as Error)?.message ?? error);
        const extraField =
          /(?:^|\n)(?:Uncaught )?ArgumentValidationError: Object contains extra field `(outbox|ack_positions)` that is not in the validator\.(?=\r?$|\r?\n)/m.exec(
            message,
          )?.[1];
        if (/^Path:/m.test(message)) throw error;
        if (request.outbox && extraField === "outbox") {
          state.retryOutboxAfter = performance.now() + 60_000;
        } else if (request.ack_positions && extraField === "ack_positions") {
          state.ackFlagSupported = false;
          console.warn(
            "[sync] server lacks ack_positions; falling back to unflagged dispatch",
          );
        } else {
          throw error;
        }
      }
    }
  }
}

// Actions whose caller reverts the painted change and says why in its own
// words (hooks/useRoomRecording, lib/calls/guestDoorActions): the generic
// "didn't go through" line would tell the person the same refusal twice.
const CALLER_REPORTED_ACTIONS = new Set([
  "forceSessionMove",
  "cancelSessionMove",
  "chooseSessionMoveDestination",
  "setRoomRecording",
  "deleteCallRecording",
  "setCallShareVideo",
  "setCallAgentFace",
  "admitGuestKnock",
  "denyGuestKnock",
  "removeCallGuest",
  // The meeting link field takes its stub back, puts the link back and says the server's words (calls MeetingBotField).
  "sendMeetingBot",
  // Live artifact writes: the live layer puts the rows back and says "Not saved: <why>" once per write.
  "applyLiveOps",
  "liveSendOps",
]);

// The quote record's writes (store saveQuoteDrafts / removeQuoteDrafts). The
// composer's batch is the person's state and works the same without them, so
// a refusal (a backend from before quoteDrafts, a conversation since lost) is
// news to nobody: no toast, no failure mark, no error report.
const QUIET_ACTIONS = new Set(["saveQuoteDrafts", "removeQuoteDrafts"]);

// chat.markRead's refusal of a marker that was deleted or sits in another
// room, from servers deployed before markRead stopped refusing it.
const STALE_READ_MARKER = "That message is not in this channel";
// chat.openDm's refusal in a team whose chat is off (requireTeamFeature).
const CHAT_OFF = featureOffMessage(TEAM_FEATURE_CATALOG, "chat");

// Refusals the dispatch failure toast (providers.tsx DispatchFailureToast)
// has already told the person about. The engine hands the caller the same
// error object it reported, so a caller's own catch can stay quiet instead of
// toasting the raw server text a second time.
const reportedFailures = new WeakSet<object>();

/** Whether the person already heard about this dispatch error from the failure toast. */
export function wasDispatchFailureReported(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && reportedFailures.has(error)
  );
}

import { dispatchRefusalReason } from "./dispatchRefusal";
export { dispatchRefusalReason };

/**
 * A caller's toast for a failed write: nothing when the failure toast already
 * said it, otherwise the refusal's reason, never the raw Convex error with its
 * request id and stack.
 */
export function toastWriteError(error: unknown, fallback: string): void {
  if (wasDispatchFailureReported(error)) return;
  const reason = dispatchRefusalReason(
    humanizeConvexError(error, ""),
    fallback,
  );
  toast.error(reason.charAt(0).toUpperCase() + reason.slice(1));
}

/** The handler `_setDispatchError` takes: a dispatch gave up after its retries. */
export function applyDispatchFailure(
  action: string,
  error: unknown,
  args?: unknown,
): void {
  if (
    action === "answerApprovalCard" &&
    Array.isArray(args) &&
    typeof args[0] === "string"
  )
    useInboxStore.getState().finishApprovalCard(args[0], false);
  if (QUIET_ACTIONS.has(action)) {
    console.warn(`[sync] ${action} not recorded`, error);
    return;
  }
  // A read mark is bookkeeping nobody asked for, so its refusal is news
  // about the cache, not about an action, and nothing to report. A room the
  // server no longer shows this viewer (left, removed, the team's chat off)
  // is retired locally; a marker that is gone or in another room just leaves
  // the old mark standing. "Mark channel read didn't go through" names no
  // action the user took.
  if (
    action === "markChannelRead" &&
    Array.isArray(args) &&
    typeof args[0] === "string"
  ) {
    if (isChatRoomRefusal(error)) {
      console.warn(`[sync] ${action} refused: room gone`, error);
      useInboxStore.getState().retireChatChannel(args[0]);
      return;
    }
    if (humanizeConvexError(error, "") === STALE_READ_MARKER) {
      console.warn(`[sync] ${action} refused: stale marker`, error);
      return;
    }
  }
  // A DM open in a team whose chat is off asked for a room the server will
  // never make. The surface that asked should not have drawn (an off feature
  // has no UI), so the stub it painted goes and nothing is reported.
  if (
    action === "dispatchOpenDm" &&
    Array.isArray(args) &&
    typeof args[0] === "string" &&
    humanizeConvexError(error, "") === CHAT_OFF
  ) {
    console.warn(`[sync] ${action} refused: chat off`, error);
    useInboxStore.getState().retireChatChannel(args[0]);
    return;
  }
  console.error(`[sync] dispatch failed after retries: ${action}`, error);
  // The write the person (or an effect) asked for never landed. Report it with
  // the window's recent write trail, so the report names what led up to it.
  captureError(error instanceof Error ? error : new Error(String(error)), {
    source: "dispatch",
    action,
    target:
      Array.isArray(args) && typeof args[0] === "string" ? args[0] : undefined,
    permanent: isPermanentDispatchError(error),
    recentWrites: getWriteLog()
      .slice(-15)
      .map(
        (e) =>
          `${new Date(e.ts).toISOString()} ${e.action} ${e.source}${e.key ? `(${e.key})` : ""} ${e.ids.join(",")}${e.err ? ` ERR ${e.err}` : ""}`,
      ),
  });
  // COMMAND_ID_REUSED on a send means the server already holds a receipt
  // for this client id: the message was delivered; only a redrive that
  // rebuilt the payload with different bytes (e.g. a pending row persisted
  // before mention expansion was recorded) got refused. Surfacing it would
  // toast "didn't go through" and mark a delivered bubble as failed.
  if (
    action === "sendMessage" &&
    /COMMAND_ID_REUSED/.test(String((error as Error)?.message ?? error))
  ) {
    return;
  }
  useInboxStore.setState((s) => ({ dispatchErrors: s.dispatchErrors + 1 }));
  // A permanent rejection is dropped from the outbox (no re-drive will
  // land it), so it's the user's only chance to hear their action didn't
  // take: record it for the platform's feedback surface to render.
  if (
    (action === "forceSessionMove" || SESSION_COMMAND_ACTIONS.has(action)) &&
    Array.isArray(args) &&
    typeof args[0] === "string"
  )
    recordSessionCommandDispatchError(args[0], error);
  if (isPermanentDispatchError(error) && !CALLER_REPORTED_ACTIONS.has(action)) {
    // An org edit the rail rejected for good has no echo coming: stop
    // replaying its intent, put the draft back, and say so. Only here: a
    // transient exhaustion (a backend timeout) leaves the parked outbox
    // row to re-drive, so its intent stays open and the echo settles it;
    // reverting it would put a ghost back while the accept still lands.
    for (const text of dropRejectedOrgIntent(
      useInboxStore.getState(),
      action,
      args,
      error,
    ))
      toast.error(text);
    // A refused wait has no echo coming and no lock to roll back. A follower
    // teed the painted wait to the host, so the rollback goes there too.
    if (
      action === "addWait" &&
      Array.isArray(args) &&
      typeof args[0] === "string" &&
      typeof args[1]?.id === "string"
    ) {
      const before = useInboxStore.getState().tasks;
      useInboxStore.getState().rollbackWait(args[0], args[1].id);
      offerRollbackToHost(action, "tasks", "waits", before);
    }
    // A refused "Send now" has no lock to roll back either: the rows it let
    // go return to the line, here and on the host.
    if (
      action === "releaseQueued" &&
      Array.isArray(args) &&
      typeof args[0] === "string"
    ) {
      const before = useInboxStore.getState().pendingMessageStatus;
      useInboxStore.getState().rollbackRelease(args[0]);
      offerRollbackToHost(action, "pendingMessageStatus", "inflight", before);
    }
    if (typeof error === "object" && error !== null)
      reportedFailures.add(error);
    useInboxStore.setState({
      lastDispatchFailure: {
        action,
        args,
        message:
          typeof (error as { data?: unknown })?.data === "string"
            ? humanizeConvexError(error)
            : String((error as Error)?.message ?? error),
        at: Date.now(),
      },
    });
  }
  if (action === "sendMessage" && Array.isArray(args)) {
    // Args mirror dispatch.sendMessage: [conversation_id, content, image_ids, client_id].
    const [convId, , , clientId] = args as [
      string?,
      unknown?,
      unknown?,
      string?,
    ];
    // The optimistic bubble is the only copy of the user's text once the
    // server rejects the send (nothing was written). Mark it failed so the
    // reconcile prune keeps it and the thread shows "Failed to send"
    // instead of silently dropping what the user typed.
    if (typeof convId === "string" && typeof clientId === "string") {
      useInboxStore.getState().markOptimisticAsFailed(convId, clientId);
    }
    // A send into a conversation whose server row was deleted (cached ghost).
    // Flag it so the view can offer "restore" instead of failing silently.
    if (
      typeof convId === "string" &&
      /conversation_deleted/.test(String(error))
    ) {
      useInboxStore.getState().markServerDeleted(convId);
    }
  }
  // The same rule for a chat send, through the same one mechanism. Args
  // mirror dispatchChatSend: [channel_id, content, client_id, opts]. The
  // optimistic row is the only copy of what was typed, so mark it failed:
  // the message then renders with its retry affordance instead of sitting
  // there looking sent. A retry re-dispatches the SAME client id, which
  // chat.sendMessage dedupes, so this can never double-post. The reason
  // is the server's own line ("Channel not found", "This channel is
  // archived"), not the client wrapper, so the row can say WHY.
  if (action === "dispatchChatSend" && Array.isArray(args)) {
    const clientId = args[2];
    if (typeof clientId === "string") {
      useInboxStore
        .getState()
        .markChatSendFailed(clientId, humanizeConvexError(error, ""));
    }
  }
}
