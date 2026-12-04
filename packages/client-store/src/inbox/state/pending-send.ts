import { agentStatusAt } from "@codecast/inbox/session-liveness";
import { isInterruptControlMessage } from "../../inbox-overlays";
import type { InboxSession } from "../../inbox-store";
import {
  type Message,
  pendingSendEchoed,
  settledSendPassed,
} from "../../slices/messages-slice";
import type { AgentStatusFacts } from "../utils/session-classify";
import { isHostedAgentType } from "@codecast/agent-clients/agentClients";
import { parseDecisionAnswer } from "@codecast/decisions/decisionAnswers";
import { DEAD_AGENT_STATUSES } from "@codecast/inbox/inboxProjection";
import { ACTIVE_AGENT_STATUSES } from "@codecast/sessions/agentStatus";

export const EMPTY_PENDING_SEND_IDS: ReadonlySet<string> = new Set<string>();

export function pendingSendConsumed(
  session:
    | (AgentStatusFacts & Pick<InboxSession, "is_idle" | "has_pending">)
    | undefined,
  sentBaselineTs?: number,
): boolean {
  if (
    !session ||
    session.has_pending ||
    sentBaselineTs == null ||
    (session.updated_at ?? 0) <= sentBaselineTs
  )
    return false;
  const status = agentStatusAt(session, Date.now());
  return (
    !!session.is_idle ||
    !!(
      status &&
      (ACTIVE_AGENT_STATUSES.has(status) || DEAD_AGENT_STATUSES.has(status))
    )
  );
}

export const PENDING_SEND_PRUNE_GRACE_MS = 15_000;

export type DecisionEvidence = {
  sessionDecisions: Record<string, { status: string } | undefined>;
  pending: Record<string, unknown>;
};

function hostedAnswerTaken(
  session: Pick<InboxSession, "has_pending" | "updated_at"> | undefined,
  sentBaselineTs: number,
  decisionId: string | undefined,
  decisions: DecisionEvidence | undefined,
): boolean {
  if (
    !session ||
    session.has_pending ||
    (session.updated_at ?? 0) <= sentBaselineTs
  )
    return false;
  if (!decisionId || !decisions) return false;
  if (decisions.pending[`sessionDecisions:${decisionId}:status`]) return false;
  return decisions.sessionDecisions[decisionId]?.status !== "pending";
}

export function reconcilePendingSendForSession(
  pendingMessages: Record<string, Message[]>,
  convId: string,
  session:
    | (AgentStatusFacts &
        Pick<InboxSession, "is_idle" | "has_pending" | "agent_type">)
    | undefined,
  _focusedConvId: string | null,
  localMessages?: Message[],
  decisions?: DecisionEvidence,
): boolean {
  const pending = pendingMessages[convId];
  if (!pending?.length) return false;
  let changed = false;
  const kept = pending.filter(
    (m) =>
      m._isLocalQueue ||
      !(
        pendingSendEchoed(m, localMessages ?? []) ||
        settledSendPassed(m, localMessages ?? [])
      ),
  );
  const hosted = isHostedAgentType(session?.agent_type);
  for (const message of kept) {
    if (message._isFailed || message._isSettled || message._isLocalQueue)
      continue;
    const sentAt = message._sentBaselineTs ?? message.timestamp;
    const answers = hosted
      ? parseDecisionAnswer(message.content)?.id
      : undefined;
    if (answers) {
      if (!hostedAnswerTaken(session, sentAt, answers, decisions)) continue;
    } else {
      if (
        !isInterruptControlMessage(message.content) &&
        !/^\/(?:model|effort)(?:\s|$)/.test(message.content ?? "")
      )
        continue;
      if (Date.now() - message.timestamp < PENDING_SEND_PRUNE_GRACE_MS)
        continue;
      if (!pendingSendConsumed(session, sentAt)) continue;
    }
    message._isSettled = true;
    delete message._isOptimistic;
    delete message._isQueued;
    changed = true;
  }
  if (kept.length !== pending.length) {
    if (kept.length) pendingMessages[convId] = kept;
    else delete pendingMessages[convId];
    changed = true;
  }
  return changed;
}
