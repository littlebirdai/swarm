import { useRef, useState } from "react";
import { teamMembersOf } from "../lib/activeTeam";
import { useTrackedStore } from "../store/inboxStore";
import { isRelayViewerEntryActive } from "../store/relay-viewer-presence-slice";
import {
  relayDocCursorRows,
  relayDocCursorRowsSig,
  type RelayDocCursorRow,
} from "../store/relay-doc-cursor-rows";
import {
  useRelayDocTarget,
  useSubscribeRelayDoc,
} from "./use-sync-relay-doc-presence";
import { useWatchEffect } from "./useWatchEffect";

const SIGNAL_TTL_MS = 15_000;
const REFRESH_MS = 10_000;
const NO_ROWS: RelayDocCursorRow[] = [];

export type DocEditorCursor = { from: number; to: number; version: number };

export function useDocEditorPresence(
  docId: string,
  enabled: boolean,
): {
  rows: RelayDocCursorRow[];
  publishCursor: (cursor: DocEditorCursor | null) => void;
} {
  const target = useRelayDocTarget(docId, enabled);
  const { client, hub, ready } = target;
  const viewer = client?.viewerAccount;
  const st = useTrackedStore([
    (s) => {
      const entry = s.relayViewerPresence[docId];
      return isRelayViewerEntryActive(entry, viewer)
        ? relayDocCursorRowsSig(entry, teamMembersOf(s))
        : "";
    },
  ]);
  const entry = st.relayViewerPresence[docId];
  const rows =
    enabled && isRelayViewerEntryActive(entry, viewer)
      ? relayDocCursorRows(entry, teamMembersOf(st))
      : NO_ROWS;

  const live = ready && enabled && hub !== null && client !== null;
  const targetRef = useRef<{ client: typeof client; hub: string | null }>({
    client: null,
    hub: null,
  });
  const cursorRef = useRef<DocEditorCursor | null>(null);
  const sentRef = useRef(false);

  const sendCursor = () => {
    const { client: c, hub: h } = targetRef.current;
    if (!c || !h) return;
    const cursor = cursorRef.current;
    if (!cursor) {
      if (!sentRef.current) return;
      sentRef.current = false;
      c.publish(
        {
          v: 1,
          hub: { kind: "session", id: h },
          type: "draft_cursor",
          cursor: null,
        },
        0,
      );
      return;
    }
    sentRef.current = true;
    c.publish(
      {
        v: 1,
        hub: { kind: "session", id: h },
        type: "draft_cursor",
        cursor: {
          revision: cursor.version,
          anchor: cursor.to,
          head: cursor.from,
        },
      },
      SIGNAL_TTL_MS,
    );
  };

  useWatchEffect(() => {
    if (!live || !client || !hub) return;
    targetRef.current = { client, hub };
    const target = { kind: "session" as const, id: hub };
    const publishPresence = () =>
      client.publish(
        {
          v: 1,
          hub: target,
          type: "presence",
          state: "active",
          in_draft: false,
        },
        SIGNAL_TTL_MS,
      );
    publishPresence();
    sendCursor();
    const iv = setInterval(() => {
      publishPresence();
      sendCursor();
    }, REFRESH_MS);
    return () => {
      clearInterval(iv);
      targetRef.current = { client: null, hub: null };
      sentRef.current = false;
      client.publish(
        { v: 1, hub: target, type: "presence", state: "left", in_draft: false },
        0,
      );
    };
  }, [live, client, hub]);

  const [publishCursor] = useState(() => (cursor: DocEditorCursor | null) => {
    cursorRef.current = cursor;
    sendCursor();
  });

  useSubscribeRelayDoc(target);
  return { rows, publishCursor };
}
