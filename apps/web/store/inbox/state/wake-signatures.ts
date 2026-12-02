import {
  isSessionDismissed,
  isSessionKilled,
} from "../../../lib/sessionRetirement";
import { convHasPendingSend } from "../../inboxOverlays";
import type { InboxSession, PrStatus } from "../../inboxStore";
import type { Message } from "../../slices/messages-slice";
import { makeCollectionSig } from "../../wakeSig";
import {
  isSessionHidden,
  orchestrationGroupLabelOf,
} from "../utils/session-classify";
import { sessionSortRank } from "../utils/session-rank";
import { nestParentIdOf } from "@codecast/convex/convex/ccAccountsShared";
import { rowLastTurnAllowsPark } from "@codecast/inbox/inboxProjection";

export const membershipTimeSig = makeCollectionSig<InboxSession>(
  (s) =>
    `${Math.floor((s.updated_at ?? 0) / 60_000)}|${s.inbox_pinned_at ?? ""}|${s.inbox_dismissed_at ?? ""}|${s.inbox_stashed_at ?? ""}|${s.inbox_snoozed_until ?? ""}|${s.inbox_killed_at ?? ""}|${s.inbox_adopted_at ?? ""}`,
);

export function sessionStructuralSig(s: InboxSession): string {
  return [
    s._id,
    s.agent_status === "hibernated" ? 1 : 0,
    sessionSortRank(s).join(","),
    isSessionHidden(s) ? 1 : 0,
    isSessionDismissed(s) ? 1 : 0,
    s.inbox_stashed_at ? 1 : 0,
    isSessionKilled(s) ? 1 : 0,
    s.inbox_snoozed_until ?? 0,

    s.is_deferred ? (s.inbox_deferred_at ?? 0) : 0,
    nestParentIdOf(s) || "",

    s.inbox_adopted_at ? 1 : 0,
    s.forked_from || "",
    orchestrationGroupLabelOf(s) || "",

    s.assigned_ping ? 1 : 0,

    s.owner_user_id || "",
    s.owned_by_me ? 1 : 0,

    s.org_role_id || "",
    s.standing_role_id || "",

    s.loop_state ? `${s.loop_state.status}:${s.loop_state.wakeup_at}` : "",

    s.armed_trigger_kind || "",

    s.pr_status ? `${s.pr_status.number}:${s.pr_status.state}` : "",

    s.browser_pane_offer
      ? `${s.browser_pane_offer.offered_at}:${s.browser_pane_offer.opened_at ?? 0}`
      : "",
    s.git_remote_url || "",
    s.git_branch || "",
    s.worktree_branch || "",
    s.owner_device_id || "",
    s.cloud_placement || "",
    s.cloud_workspace || "",
    s.cloud_seed?.base || "",
    s.local_mirror
      ? `${s.local_mirror.device_id}:${s.local_mirror.status}:${s.local_mirror.last_landed_at ?? 0}:${s.local_mirror.files?.length ?? 0}`
      : "",
    s.migration_batch_id || "",
    rowLastTurnAllowsPark(s) ? 1 : 0,

    s.image_preview_url || "",

    s.thread_state_at || 0,

    s.open_comment_threads || 0,
    s.last_comment_at || 0,
  ].join("\x1f");
}

export const sessionsWakeSig =
  makeCollectionSig<InboxSession>(sessionStructuralSig);

export const ownTeamRowsSig = makeCollectionSig<InboxSession>(
  (s) =>
    `${s._id}|${s.team_id ?? ""}|${s.is_private === undefined ? "" : s.is_private ? 1 : 0}|${s.team_visibility ?? ""}|${s.user_id ?? ""}`,
);

let _pendingSendSigRef: unknown;

let _pendingSendSig = "";

export function pendingSendWakeSig(
  pendingMessages: Record<string, Message[]>,
): string {
  if (pendingMessages === _pendingSendSigRef) return _pendingSendSig;
  const ids: string[] = [];
  for (const id in pendingMessages) {
    if (convHasPendingSend(pendingMessages[id])) ids.push(id);
  }
  _pendingSendSigRef = pendingMessages;
  _pendingSendSig = ids.sort().join(",");
  return _pendingSendSig;
}

export const placementDecisionsSig = makeCollectionSig((d: any) =>
  d?.status === "pending" && d.in_queue !== false
    ? `${d._id}|${d.conversation_id}|${d.blocking}|${d.stack_id ?? ""}`
    : "",
);

type PendingSendSigSlots = {
  _pendingSendSigRef: unknown;
  _pendingSendSig: string;
};

export function __wakeSignaturesWindowSlots() {
  return {
    fresh: (): PendingSendSigSlots => ({
      _pendingSendSigRef: undefined,
      _pendingSendSig: "",
    }),
    get: (): PendingSendSigSlots => ({ _pendingSendSigRef, _pendingSendSig }),
    set: (s: PendingSendSigSlots): void => {
      _pendingSendSigRef = s._pendingSendSigRef;
      _pendingSendSig = s._pendingSendSig;
    },
  };
}
