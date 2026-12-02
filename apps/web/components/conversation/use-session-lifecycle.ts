import { useCallback } from "react";
import { toast } from "sonner";
import { useNowWhen } from "../../hooks/useCoarseNow";
import type { useManagedSessionFields } from "../../hooks/useManagedSessionFields";
import {
  useSessionRestart,
  ghostRestartContextFor,
} from "../../hooks/useSessionRestart";
import { isIdleLandingStub, useInboxStore } from "../../store/inboxStore";
import {
  isActiveAgentStatus,
  type LiveAgentStatus,
} from "../../lib/pendingBanner";
import {
  sessionStartupState,
  SESSION_STARTING_GRACE_MS,
} from "../../lib/sessionLifecycle";
import { followRestoredConversation } from "../../lib/followRestoredConversation";
import { sessionDisconnected } from "./agentStatusPill";
import type { ConversationData } from "./types";

const WORKING_WINDOW_MS = 45 * 1000;
const CONNECTED_WINDOW_MS = 5 * 60 * 1000;
const FRESH_SESSION_WINDOW_MS = 120_000;

export interface SessionLifecycleInput {
  conversation: ConversationData | null | undefined;
  managedSession: ReturnType<typeof useManagedSessionFields>;
  lastActivityAt: number;
  lastMessageRole: string | undefined;
  isThinking: boolean;
}

function restartNotify(kind: "success" | "error" | "info", message: string) {
  if (kind === "error") toast.error(message);
  else if (kind === "success") toast.success(message);
  else toast(message);
}

export function useSessionLifecycle({
  conversation,
  managedSession,
  lastActivityAt,
  lastMessageRole,
  isThinking,
}: SessionLifecycleInput) {
  const startedAtForClock = conversation?.started_at ?? 0;
  const now = useNowWhen((t) => {
    const idle = t - lastActivityAt;
    const age = t - startedAtForClock;
    return `${idle < WORKING_WINDOW_MS ? 1 : 0}${idle < CONNECTED_WINDOW_MS ? 1 : 0}${age < SESSION_STARTING_GRACE_MS ? 1 : 0}${age < FRESH_SESSION_WINDOW_MS ? 1 : 0}`;
  }, 10_000);
  const active = !!conversation && conversation.status === "active";
  const isSessionConnected =
    active && now - lastActivityAt < CONNECTED_WINDOW_MS;
  const isConversationLive =
    isSessionConnected &&
    now - lastActivityAt < WORKING_WINDOW_MS &&
    lastMessageRole === "assistant";
  const isSessionDisconnected = sessionDisconnected({
    active,
    isConnected: managedSession?.is_connected,
    recentlyMoved: isSessionConnected,
    agentType: conversation?.agent_type,
  });
  const sessionAge = now - (conversation?.started_at ?? 0);
  const isNewEmptySession = active && (conversation?.message_count ?? 0) === 0;
  const isFreshFork =
    active &&
    !!conversation?.forked_from &&
    sessionAge < FRESH_SESSION_WINDOW_MS;
  const conversationId = conversation?._id;
  const idleLandingStub = useInboxStore((st) =>
    isIdleLandingStub(st, conversationId),
  );
  const isFreshSession = (isNewEmptySession && !idleLandingStub) || isFreshFork;
  const sessionStartup = sessionStartupState({
    isConnected: managedSession?.is_connected,
    ageMs: sessionAge,
  });
  const isSessionStarting = isFreshSession && sessionStartup === "starting";
  const isSessionReady =
    isFreshSession &&
    sessionStartup === "ready" &&
    sessionAge < FRESH_SESSION_WINDOW_MS;

  const restartLive =
    !!managedSession?.is_connected ||
    isConversationLive ||
    isThinking ||
    isActiveAgentStatus(
      managedSession?.agent_status as LiveAgentStatus | undefined,
    );
  const restartGhostContext = useCallback(
    () => (conversationId ? ghostRestartContextFor(conversationId) : {}),
    [conversationId],
  );
  const onRestartRestored = useCallback(
    (res: unknown) =>
      conversationId ? followRestoredConversation(res, conversationId) : false,
    [conversationId],
  );
  const restart = useSessionRestart({
    conversationId: conversationId ?? "",
    isLive: restartLive,
    ghostContext: restartGhostContext,
    onRestored: onRestartRestored,
    notify: restartNotify,
  });

  return {
    now,
    isSessionConnected,
    isConversationLive,
    isSessionDisconnected,
    isSessionStarting,
    isSessionReady,
    restart,
  };
}
