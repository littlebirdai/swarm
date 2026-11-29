"use client";

import { useCallback, useState } from "react";
import { useMutation } from "convex/react";
import { toast } from "sonner";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { useNowWhen } from "../../hooks/useCoarseNow";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useParticipantRequests } from "../../hooks/use-participants";
import { useShallow } from "zustand/react/shallow";
import { useInboxStore } from "../../store/inboxStore";

const RENEW_MS = 20_000;
const actionClass =
  "rounded border border-sol-border px-2 py-0.5 hover:text-sol-text";

function useReceiptTime<T>(value: T): number | undefined {
  const [receipt, setReceipt] = useState<{ value: T; at: number }>();
  useWatchEffect(() => {
    setReceipt({ value, at: Date.now() });
  }, [value]);
  return receipt?.value === value ? receipt?.at : undefined;
}

export function TeamTerminal({
  conversationId,
}: {
  conversationId: Id<"conversations">;
}) {
  const args = { conversation_id: conversationId };
  const { data: status, error } = useQueryNoThrow(
    api.terminalWatch.status,
    args,
  );
  if (status?.role === "owner")
    return <TeamTerminalOwner conversationId={conversationId} />;
  if (status?.role === "viewer")
    return <TeamTerminalViewer conversationId={conversationId} />;
  return (
    <div role="status" className="px-3 py-1 text-meta text-sol-text-muted">
      {status === undefined && !error
        ? "Loading terminal…"
        : "Terminal unavailable"}
    </div>
  );
}

function TeamTerminalOwner({
  conversationId,
}: {
  conversationId: Id<"conversations">;
}) {
  const { data: watchers } = useQueryNoThrow(api.terminalWatch.watchers, {
    conversation_id: conversationId,
  });
  useParticipantRequests(conversationId);
  const lowering = useInboxStore(
    useShallow((state) =>
      (watchers ?? [])
        .filter((watcher) => {
          const entry =
            state.pending[`participantRequests:${watcher.participant_id}:rung`];
          return entry?.type === "field" && entry.value !== "type";
        })
        .map((watcher) => watcher.participant_id),
    ),
  );
  const lowered = new Set<string>(lowering);
  const receivedAt = useReceiptTime(watchers);
  const liveWatchers = (now: number) =>
    receivedAt === undefined
      ? []
      : (watchers?.filter(
          (watcher) =>
            receivedAt + watcher.remaining_ms > now &&
            !lowered.has(watcher.participant_id),
        ) ?? []);
  const now = useNowWhen(
    (time) =>
      liveWatchers(time)
        .map((watcher) => watcher.user_id)
        .join(","),
    1_000,
  );
  const shown = liveWatchers(now);
  const stop = (watcher: (typeof shown)[number]) =>
    void useInboxStore
      .getState()
      .changeParticipant({
        kind: "lower",
        conversationId,
        participantId: watcher.participant_id,
        userId: watcher.user_id,
        rung: "drive",
      })
      .catch(() => toast.error("Could not stop viewer"));

  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-sol-border/30 px-3 py-1 text-meta text-sol-text-muted">
      <span>Terminal viewers</span>
      <ul aria-label="Terminal viewers" className="flex flex-wrap gap-2">
        {shown.length === 0 && <li>None</li>}
        {shown.map((watcher) => (
          <li key={watcher.user_id} className="inline-flex items-center gap-1">
            <span>{watcher.name}</span>
            <button
              type="button"
              className={actionClass}
              aria-label={`Stop ${watcher.name} watching`}
              onClick={() => stop(watcher)}
            >
              Stop
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

type ViewerProps = {
  conversationId: Id<"conversations">;
  share: Id<"terminal_watch_shares">;
};

function TeamTerminalViewer({
  conversationId,
}: {
  conversationId: Id<"conversations">;
}) {
  const [watching, setWatching] = useState<Id<"terminal_watch_shares"> | null>(
    null,
  );
  const [joining, setJoining] = useState(false);
  const open = useMutation(api.terminalWatch.open);
  const watch = useMutation(api.terminalWatch.watch);
  const leave = useMutation(api.terminalWatch.leave);
  const args = { conversation_id: conversationId };
  useWatchEffect(() => {
    if (!watching) return;
    return () => {
      void leave({ conversation_id: conversationId, share: watching }).catch(
        () => {},
      );
    };
  }, [watching, leave, conversationId]);
  const stop = useCallback((on: boolean) => {
    if (!on) setWatching(null);
  }, []);
  const join = async () => {
    const target = await open(args);
    if (!target || !(await watch({ ...args, share: target, renew: false })))
      return null;
    return target;
  };

  return (
    <div className="border-b border-sol-border/30 text-meta text-sol-text-muted">
      <div className="flex items-center gap-2 px-3 py-1">
        {watching && <span>Terminal · Read-only</span>}
        <button
          type="button"
          className={actionClass}
          disabled={joining}
          onClick={() => {
            if (watching) {
              setWatching(null);
              return;
            }
            setJoining(true);
            void join()
              .then(
                (target) => {
                  setWatching(target);
                  if (!target) toast.error("Terminal watching is unavailable");
                },
                () => toast.error("Could not open terminal"),
              )
              .finally(() => setJoining(false));
          }}
        >
          {watching ? "Close terminal view" : "Watch terminal"}
        </button>
      </div>
      {watching && (
        <TeamTerminalScreen
          conversationId={conversationId}
          share={watching}
          stop={stop}
        />
      )}
    </div>
  );
}

function TeamTerminalScreen({
  conversationId,
  share,
  stop,
}: ViewerProps & { stop: (watching: boolean) => void }) {
  const watch = useMutation(api.terminalWatch.watch);
  const { data: screen, error } = useQueryNoThrow(api.terminalWatch.screen, {
    conversation_id: conversationId,
    share,
  });
  const receivedAt = useReceiptTime(screen);
  const status = (time: number) => {
    if (error || screen === null) return "ended";
    if (screen === undefined || receivedAt === undefined || screen.connecting)
      return "connecting";
    if (receivedAt + screen.expires_in_ms <= time) return "ended";
    return screen.text === null || receivedAt + screen.stale_in_ms <= time
      ? "paused"
      : "live";
  };
  const now = useNowWhen(status, 1_000);
  const state = status(now);
  const ended = state === "ended";

  useWatchEffect(() => {
    if (ended) {
      stop(false);
      return;
    }
    let active = true;
    const timer = setInterval(() => {
      void watch({ conversation_id: conversationId, share, renew: true })
        .then((ok) => {
          if (active && !ok) stop(false);
        })
        .catch(() => {});
    }, RENEW_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [conversationId, share, ended, stop, watch]);

  if (state === "ended") return null;
  if (state !== "live") {
    return (
      <div role="status" className="px-3 py-3">
        {state === "connecting" ? "Connecting…" : "Terminal paused"}
      </div>
    );
  }
  return (
    <pre
      aria-label="Read-only terminal screen"
      className="max-h-72 overflow-auto whitespace-pre bg-sol-bg px-3 py-2 font-mono text-sol-text"
    >
      {screen?.text}
    </pre>
  );
}
