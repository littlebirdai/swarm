import { useContext, useRef } from "react";

import { useWatchEffect } from "./useWatchEffect";
import { teamMembersOf } from "../lib/activeTeam";
import { relayDraftText } from "../lib/relay-draft-text";
import {
  RelayPresenceAvailableContext,
  RelayPresenceContext,
  type RelayPresenceClient,
} from "../lib/relay-presence-context";
import { useInboxStore, useTrackedStore } from "../store/inboxStore";
import {
  isRelayViewerEntryActive,
  relayViewerAnchorsSig,
  relayViewerHasPeers,
  relayViewerMessageAnchorSig,
  relayViewerRows,
  relayViewerRowsSig,
} from "../store/relay-viewer-presence-slice";
import {
  composeConversationId,
  useRelayViewerTargetState,
  useSubscribeRelayViewer,
  useSyncRelayViewerSendRights,
} from "./use-sync-relay-viewer-presence";
import {
  useRelayDocTarget,
  useSubscribeRelayDoc,
} from "./use-sync-relay-doc-presence";

export type PresenceAnchor = { message_id: string; offset: number };

export type PresenceRow = {
  user_id: string;
  user_name: string;
  user_color: string;
  user_image?: string;
  draft_text?: string;
  /** compose: rows only. Their caret in the shared draft; present only while their box is in it and focused. */
  cursor_pos?: number;
  /** compose: rows only. Their box has joined the shared draft, focused or not. */
  in_draft?: boolean;
  /** compose: rows only. Whether this person may send into the session; false makes their draft a suggestion. */
  can_send?: boolean;
  /** compose: rows only. Where this person is reading the transcript. */
  anchor?: PresenceAnchor;
  /** compose: rows only. When the anchor last moved; the heartbeat does not touch it. */
  anchor_at?: number;
  /** compose: rows only. Others' drafts this person just sent as parts of one joint turn. */
  claims?: Array<{
    user_id: string;
    text: string;
    at: number;
    how?: string;
    seq?: number;
  }>;
};

const NO_ROWS: PresenceRow[] = [];
const RELAY_SIGNAL_TTL_MS = 15_000;
const RELAY_REFRESH_MS = 10_000;
const DRAFT_DEBOUNCE_MS = 250;

export type PresenceRowsFilter = {
  scope?: "all" | "draft" | "anchors" | "message";
  messageId?: string;
  sharedRevision?: number | null;
};

function presenceKey(docId: string): string {
  return composeConversationId(docId) ?? docId;
}

/** Read-only: who else is on a doc id. Several surfaces may read one id; only one broadcasts. */
export function usePresenceRows(
  docId: string,
  enabled: boolean,
  filter?: PresenceRowsFilter,
): PresenceRow[] {
  const relayClient = useContext(RelayPresenceContext);
  const relayAvailable = useContext(RelayPresenceAvailableContext);
  const key = presenceKey(docId);
  const viewerAccount = relayClient?.viewerAccount;
  const scope = filter?.scope ?? "all";
  const messageId = filter?.messageId;
  const sharedRevision = filter?.sharedRevision;
  const live = Boolean(relayAvailable && enabled);

  const st = useTrackedStore([
    (s) => {
      if (!live) return "";
      const entry = s.relayViewerPresence[key];
      if (!entry) return "pending";
      const status = entry.status;
      if (!isRelayViewerEntryActive(entry, viewerAccount)) return status;
      const roster = teamMembersOf(s);
      if (scope === "message" && messageId !== undefined)
        return relayViewerMessageAnchorSig(entry, roster, messageId);
      if (scope === "anchors") return relayViewerAnchorsSig(entry, roster);
      return relayViewerRowsSig(entry, roster, sharedRevision);
    },
  ]);

  if (!live) return NO_ROWS;
  const entry = st.relayViewerPresence[key];
  if (!isRelayViewerEntryActive(entry, viewerAccount)) return NO_ROWS;
  const rows = relayViewerRows(entry, teamMembersOf(st), sharedRevision);
  if (scope === "message" && messageId !== undefined)
    return rows.filter((r) => r.anchor?.message_id === messageId);
  return rows.length === 0 ? NO_ROWS : rows;
}

function useRelayTarget(docId: string, enabled: boolean) {
  const convId = composeConversationId(docId);
  const viewerState = useRelayViewerTargetState(
    convId,
    enabled && convId !== null,
  );
  const viewerAccount = viewerState.client?.viewerAccount;
  const viewerHub = viewerState.activeTarget?.hub ?? null;
  const viewerStatus = useInboxStore((s) => {
    const entry = convId ? s.relayViewerPresence[convId] : undefined;
    return viewerAccount && entry?.viewer === viewerAccount
      ? entry.status
      : undefined;
  });
  const doc = useRelayDocTarget(
    docId,
    enabled && !docId.startsWith("compose:"),
  );
  const parts = { convId, viewerState, doc };
  if (convId)
    return {
      client: viewerState.client,
      hub: viewerHub,
      ready: Boolean(
        viewerHub &&
        viewerState.client &&
        viewerState.available &&
        viewerStatus === "ready",
      ),
      ...parts,
    };
  return { client: doc.client, hub: doc.hub, ready: doc.ready, ...parts };
}

export function useDocPresence(opts: {
  docId: string;
  draftText?: string;
  /** Where this person is reading, sent with the draft (at most twice a second). */
  anchor?: PresenceAnchor | null;
  /** My caret in the shared draft (hooks/useSharedDraft); null when my box is not in one or not focused. */
  cursor?: number | null;
  cursorRevision?: number | null;
  /** My box has joined the shared draft. */
  inDraft?: boolean;
  enabled: boolean;
  forceBroadcast: boolean;
}): PresenceRow[] {
  const {
    docId,
    draftText = "",
    anchor = null,
    cursor = null,
    cursorRevision = null,
    inDraft = false,
    enabled,
    forceBroadcast,
  } = opts;
  const key = presenceKey(docId);
  const relayTarget = useRelayTarget(docId, enabled);
  const { client, hub, ready } = relayTarget;
  const viewerAccount = client?.viewerAccount;
  const hasPeers = useInboxStore((s) =>
    relayViewerHasPeers(s.relayViewerPresence[key], viewerAccount),
  );
  const present = usePresenceRows(docId, enabled, {
    scope: "all",
    sharedRevision: cursorRevision,
  });
  const broadcast = enabled && (forceBroadcast || present.length > 0);
  const live = ready && enabled && hub !== null && client !== null;

  const latestRef = useRef({ anchor, hasPeers, inDraft });
  useWatchEffect(() => {
    latestRef.current = { anchor, hasPeers, inDraft };
  }, [anchor, hasPeers, inDraft]);
  const sentReadingRef = useRef(false);

  useWatchEffect(() => {
    if (!live || !hub || !client) return;
    const target = { kind: "session" as const, id: hub };
    const publishPresence = () =>
      client.publish(
        {
          v: 1,
          hub: target,
          type: "presence",
          state: "active",
          in_draft: latestRef.current.inDraft,
        },
        RELAY_SIGNAL_TTL_MS,
      );
    const publishReading = () => {
      const latest = latestRef.current;
      if (!latest.anchor || !latest.hasPeers) return;
      sentReadingRef.current = true;
      client.publish(
        {
          v: 1,
          hub: target,
          type: "reading_cursor",
          cursor: {
            message_id: latest.anchor.message_id,
            offset: Math.min(1, Math.max(0, latest.anchor.offset)),
          },
        },
        RELAY_SIGNAL_TTL_MS,
      );
    };
    publishPresence();
    const iv = setInterval(() => {
      publishPresence();
      publishReading();
    }, RELAY_REFRESH_MS);
    return () => {
      clearInterval(iv);
      sentReadingRef.current = false;
      client.publish(
        {
          v: 1,
          hub: target,
          type: "presence",
          state: "left",
          in_draft: false,
        },
        0,
      );
    };
  }, [live, client, hub]);

  useWatchEffect(() => {
    if (!live || !hub || !client) return;
    client.publish(
      {
        v: 1,
        hub: { kind: "session", id: hub },
        type: "presence",
        state: "active",
        in_draft: inDraft,
      },
      RELAY_SIGNAL_TTL_MS,
    );
  }, [inDraft]);

  const draftCursor =
    inDraft && cursor !== null && cursorRevision !== null
      ? `${cursorRevision}:${cursor}`
      : null;
  const sentCursorRef = useRef(false);
  useWatchEffect(() => {
    if (!live || !hub || !client) return;
    const target = { kind: "session" as const, id: hub };
    if (draftCursor === null) {
      if (!sentCursorRef.current) return;
      sentCursorRef.current = false;
      client.publish(
        { v: 1, hub: target, type: "draft_cursor", cursor: null },
        0,
      );
      return;
    }
    const [revision, head] = draftCursor.split(":").map(Number);
    const publishCursor = () => {
      sentCursorRef.current = true;
      client.publish(
        {
          v: 1,
          hub: target,
          type: "draft_cursor",
          cursor: { revision, anchor: head, head },
        },
        RELAY_SIGNAL_TTL_MS,
      );
    };
    publishCursor();
    const iv = setInterval(publishCursor, RELAY_REFRESH_MS);
    return () => clearInterval(iv);
  }, [live, client, hub, draftCursor]);

  const preview = broadcast ? relayDraftText(draftText) : null;
  const sentPreviewRef = useRef(false);
  useWatchEffect(() => {
    if (!live || !hub || !client) return;
    const target = { kind: "session" as const, id: hub };
    if (preview === null) {
      if (!sentPreviewRef.current) return;
      sentPreviewRef.current = false;
      client.publish(
        { v: 1, hub: target, type: "draft_preview", preview: null },
        0,
      );
      return;
    }
    const publishPreview = () => {
      sentPreviewRef.current = true;
      client.publish(
        {
          v: 1,
          hub: target,
          type: "draft_preview",
          preview: { text: preview },
        },
        RELAY_SIGNAL_TTL_MS,
      );
    };
    const t = setTimeout(publishPreview, DRAFT_DEBOUNCE_MS);
    const iv = setInterval(publishPreview, RELAY_REFRESH_MS);
    return () => {
      clearTimeout(t);
      clearInterval(iv);
    };
  }, [live, client, hub, preview]);

  const relayAnchorAt = useRef(0);
  const anchorMessageId = anchor?.message_id ?? null;
  const anchorOffset = anchor ? Number(anchor.offset.toFixed(2)) : null;
  useWatchEffect(() => {
    if (!live || !hub || !client) return;
    const target = { kind: "session" as const, id: hub };
    if (!hasPeers || !anchorMessageId || anchorOffset === null) {
      if (sentReadingRef.current) {
        sentReadingRef.current = false;
        client.publish(
          { v: 1, hub: target, type: "reading_cursor", cursor: null },
          0,
        );
      }
      return;
    }
    const wait = Math.max(0, 500 - (Date.now() - relayAnchorAt.current));
    const publishAnchor = () => {
      relayAnchorAt.current = Date.now();
      const latest = latestRef.current;
      if (!latest.anchor || !latest.hasPeers) return;
      sentReadingRef.current = true;
      client.publish(
        {
          v: 1,
          hub: target,
          type: "reading_cursor",
          cursor: {
            message_id: latest.anchor.message_id,
            offset: Math.min(1, Math.max(0, latest.anchor.offset)),
          },
        },
        RELAY_SIGNAL_TTL_MS,
      );
    };
    if (wait === 0) {
      publishAnchor();
      return;
    }
    const t = setTimeout(publishAnchor, wait);
    return () => clearTimeout(t);
  }, [live, client, hub, hasPeers, anchorMessageId, anchorOffset]);

  useSyncRelayViewerSendRights(
    enabled ? relayTarget.convId : null,
    relayTarget.viewerState.activeTarget
      ? String(relayTarget.viewerState.activeTarget.viewer)
      : null,
  );
  useSubscribeRelayViewer(
    relayTarget.viewerState,
    enabled && relayTarget.convId !== null,
  );
  useSubscribeRelayDoc(relayTarget.doc);
  return present;
}
