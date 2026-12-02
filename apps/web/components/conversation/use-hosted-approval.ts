import { useMemo, useRef } from "react";
import { isHostedAgentType } from "@codecast/agent-clients/agentClients";
import {
  hostedApprovalAnswer,
  hostedApprovalState,
  hostedAsks,
  type HostedApprovalState,
} from "../../lib/hostedApproval";
import { useRunningPermission } from "../../hooks/useRunningPermission";
import { useInboxStore } from "../../store/inboxStore";
import {
  deriveHostedRunningPhrase,
  deriveRunningPhrase,
} from "../workingStatus";
import type { QueueItem } from "../../lib/decisionQueue";
import type { Message, TimelineItem } from "./types";

interface HostedApprovalMemo {
  msgs: unknown;
  decisions: unknown;
  id: string;
  out: HostedApprovalState;
}

export interface HostedApprovalInput {
  conversationId: string | undefined;
  agentType: string | undefined;
  agentStatus: string | undefined;
  decisionItem: QueueItem | null;
  hasDecisionStepper: boolean;
  timeline: TimelineItem[];
}

export function useHostedApproval({
  conversationId,
  agentType,
  agentStatus,
  decisionItem,
  hasDecisionStepper,
  timeline,
}: HostedApprovalInput) {
  const isHostedConv = isHostedAgentType(agentType);
  const hostedApprovalMemoRef = useRef<HostedApprovalMemo | null>(null);
  const hostedApproval = useInboxStore((st): HostedApprovalState => {
    if (!isHostedConv || !conversationId) return "none";
    const id = conversationId;
    const msgs = st.messages[id];
    const decisions = st.sessionDecisions;
    const memo = hostedApprovalMemoRef.current;
    if (
      memo &&
      memo.msgs === msgs &&
      memo.decisions === decisions &&
      memo.id === id
    )
      return memo.out;
    const out = hostedApprovalState(
      msgs as Message[] | undefined,
      Object.values(decisions) as any[],
      id,
    );
    hostedApprovalMemoRef.current = { msgs, decisions, id, out };
    return out;
  });
  const hostedStatusParked = agentStatus === "permission_blocked";
  const hostedAsking = isHostedConv
    ? hostedAsks(hostedApproval, hostedStatusParked)
    : null;
  const hostedCardPending = hostedApproval === "pending" && hostedStatusParked;
  const hostedSettledAnswer = hostedApprovalAnswer(hostedApproval);
  const hostedOwnCard =
    !!decisionItem &&
    isHostedConv &&
    !hasDecisionStepper &&
    decisionItem.source === "decide";
  const decisionId = decisionItem?.decisionId;
  const runAsk = useInboxStore(
    (st) => !!decisionId && !!st.sessionDecisions[decisionId]?.run,
  );
  const inlineApproval =
    hostedOwnCard ||
    (runAsk && !hasDecisionStepper && decisionItem?.source === "decide");
  const runningPermission = useRunningPermission(conversationId);
  const workingPhrase = useMemo(
    () =>
      hostedAsking === null
        ? deriveRunningPhrase(timeline)
        : deriveHostedRunningPhrase(timeline, hostedAsking),
    [timeline, hostedAsking],
  );
  return {
    isHostedConv,
    hostedAsking,
    hostedCardPending,
    hostedSettledAnswer,
    hostedOwnCard,
    runAsk,
    inlineApproval,
    runningPermission,
    workingPhrase,
  };
}
