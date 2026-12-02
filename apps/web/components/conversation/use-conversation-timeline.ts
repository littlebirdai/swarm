import { useMemo } from "react";
import {
  madeInTranscript,
  transcriptGitOutcomes,
} from "../../lib/gitToolOutcome";
import {
  useConversationCommits,
  useConversationPullRequests,
  useSyncConversationCommits,
  useSyncConversationPullRequestLinks,
  useSyncConversationPullRequests,
} from "../../hooks/useSyncTimeline";
import {
  useSyncConversationExternalEvents,
  useExternalEvents,
  externalEventsOldestFirst,
} from "../../hooks/useSyncExternalEvents";
import {
  isQuietExternalEvent,
  type ExternalEventRecord,
} from "../../lib/externalEvents";
import { usePendingMessageStatus } from "../../hooks/useSyncPendingPermissions";
import { useAckActiveConversation } from "../../hooks/useAckActiveConversation";
import { useInboxStore, isConvexId } from "../../store/inboxStore";
import { computeNewDividerIndex } from "../../store/slices/messages-slice";
import {
  buildCompositeTimeline,
  mergeTimelineMessages,
} from "../../lib/compositeTimeline";
import { ECHO_SKEW_MS, serverPendingBubbles } from "../../lib/pendingBanner";
import { useOwnersFromStore, type HandoffInfo } from "../OwnersBadge";
import {
  directUserOf,
  normalizePendingContent,
  parseWorkflowEventContent,
} from "./classify";
import type {
  Commit,
  ConversationData,
  Message,
  PullRequest,
  TimelineItem,
} from "./types";

const EMPTY_PENDING: any[] = [];

export interface ConversationTimelineInput {
  conversation: ConversationData | null | undefined;
  messages: Message[];
  commits: Commit[];
  pullRequests: PullRequest[];
  hasMoreAbove: boolean | undefined;
  hasMoreBelow: boolean | undefined;
  currentUserId: string | undefined;
  resolveMsgSender: (msg: Message, wireFrom?: string) => { key: string };
}

export function useConversationTimeline({
  conversation,
  messages,
  commits,
  pullRequests,
  hasMoreAbove,
  hasMoreBelow,
  currentUserId,
  resolveMsgSender,
}: ConversationTimelineInput) {
  const convIdForEvents = conversation?._id?.toString();
  useSyncConversationExternalEvents(convIdForEvents);
  const externalEventsWhere = useMemo(
    () =>
      convIdForEvents
        ? (e: ExternalEventRecord) =>
            e.conversation_id === convIdForEvents && !isQuietExternalEvent(e)
        : () => false,
    [convIdForEvents],
  );
  const conversationExternalEvents = useExternalEvents(
    externalEventsWhere,
    externalEventsOldestFirst,
  );

  const pendingConvId = conversation?._id || "";
  const pendingMsgs = useInboxStore(
    (s) => s.pendingMessages[pendingConvId] ?? EMPTY_PENDING,
  );
  const serverPending = usePendingMessageStatus(
    isConvexId(pendingConvId) ? pendingConvId : null,
  );
  const unreadAnchorAt = useInboxStore(
    (s) => s._seenUpToAt[pendingConvId] ?? 0,
  );
  useAckActiveConversation(pendingConvId);
  const enteredAt = useInboxStore((s) => s._lastViewedAt[pendingConvId] ?? 0);

  const gitLinkConversationId = conversation?._id
    ? String(conversation._id)
    : undefined;
  useSyncConversationCommits(gitLinkConversationId);
  useSyncConversationPullRequests(gitLinkConversationId);
  useSyncConversationPullRequestLinks(gitLinkConversationId);
  const linkedCommits = useConversationCommits(gitLinkConversationId);
  const linkedPullRequests = useConversationPullRequests(gitLinkConversationId);
  const transcriptOutcomes = useMemo(
    () => transcriptGitOutcomes(messages as any),
    [messages],
  );
  const outsideCommits = useMemo(
    () =>
      linkedCommits.filter(
        (c: any) =>
          typeof c.sha === "string" &&
          !madeInTranscript(c.sha, transcriptOutcomes.commitShas),
      ),
    [linkedCommits, transcriptOutcomes],
  );
  const outsidePullRequests = useMemo(
    () =>
      linkedPullRequests.filter(
        (p: any) =>
          !transcriptOutcomes.prRefs.has(`${p.repository}#${p.number}`),
      ),
    [linkedPullRequests, transcriptOutcomes],
  );
  const allCommits = useMemo(
    () => (outsideCommits.length ? [...commits, ...outsideCommits] : commits),
    [commits, outsideCommits],
  );
  const allPullRequests = useMemo(
    () =>
      outsidePullRequests.length
        ? [...pullRequests, ...outsidePullRequests]
        : pullRequests,
    [pullRequests, outsidePullRequests],
  );

  const timeline: TimelineItem[] = useMemo(() => {
    const base = buildCompositeTimeline(
      messages,
      allCommits,
      allPullRequests,
      conversationExternalEvents,
      { hasMoreAbove, hasMoreBelow },
    ) as TimelineItem[];
    const seen = new Set<string>();
    const seenContent = new Map<string, number>();
    const said = (content: string, at: number) => {
      const norm = normalizePendingContent(content);
      seenContent.set(norm, Math.max(seenContent.get(norm) ?? -Infinity, at));
    };
    let newestServerTs = 0;
    for (const item of base) {
      if (item.type === "message") {
        const m = item.data as any;
        seen.add(m._id);
        if (m.client_id) seen.add(m.client_id);
        if (m.role === "user" && m.content) said(m.content, m.timestamp);
        if (
          !m._isOptimistic &&
          !m._isQueued &&
          !m._isFailed &&
          m.timestamp > newestServerTs
        )
          newestServerTs = m.timestamp;
      }
    }
    const toAdd: any[] = pendingMsgs.filter((m: any) => {
      if (seen.has(m._id) || (m._clientId && seen.has(m._clientId)))
        return false;
      if (m.role === "user" && m.content) {
        const norm = normalizePendingContent(m.content);
        if (
          norm.startsWith("/") &&
          (seenContent.get(norm) ?? -Infinity) >= m.timestamp - ECHO_SKEW_MS
        )
          return false;
      }
      return true;
    });
    for (const m of toAdd) if (m.content) said(m.content, m.timestamp);
    toAdd.push(
      ...serverPendingBubbles(serverPending, {
        seen,
        seenContent,
        local: toAdd,
        newestServerTs,
        atLiveTail: !hasMoreBelow,
        normalize: normalizePendingContent,
      }),
    );
    return mergeTimelineMessages(base, toAdd) as TimelineItem[];
  }, [
    messages,
    allCommits,
    allPullRequests,
    conversationExternalEvents,
    pendingMsgs,
    serverPending,
    hasMoreAbove,
    hasMoreBelow,
  ]);

  const wfRunCardOwner = useMemo(() => {
    const owner = new Map<string, string>();
    for (const item of timeline) {
      if (item.type !== "message") continue;
      const m = item.data as Message;
      if (m.role !== "assistant") continue;
      const ev = parseWorkflowEventContent(m.content);
      if (ev?.__wf === "workflow_run" && ev.run_id && !owner.has(ev.run_id))
        owner.set(ev.run_id, m._id);
    }
    return owner;
  }, [timeline]);

  const firstUnseenIndex = useMemo(
    () =>
      computeNewDividerIndex(timeline, unreadAnchorAt, enteredAt, (item) => {
        if (item.type !== "message") return false;
        const m = item.data as Message;
        if (m.role !== "user") return false;
        if (!currentUserId) return false;
        return (
          resolveMsgSender(m, directUserOf((m.content ?? "").trim())?.from)
            .key === String(currentUserId)
        );
      }),
    [timeline, unreadAnchorAt, enteredAt, currentUserId, resolveMsgSender],
  );

  const ownersApi = useOwnersFromStore(pendingConvId);
  const handoffMeId = ownersApi.currentUser?._id?.toString?.();
  const handoffsByIndex = useMemo(() => {
    const byIndex = new Map<number, HandoffInfo[]>();
    if (timeline.length === 0) return byIndex;
    for (const h of ownersApi.handoffs) {
      const idx = timeline.findIndex((it) => it.timestamp >= h.at);
      const at = idx === -1 ? timeline.length : idx;
      byIndex.set(at, [...(byIndex.get(at) ?? []), h]);
    }
    return byIndex;
  }, [timeline, ownersApi.handoffs]);

  const latestMessageTimestamp = useMemo(() => {
    for (let i = timeline.length - 1; i >= 0; i--) {
      const item = timeline[i];
      if (item.type === "message" && (item.data as Message).role !== "system") {
        return item.timestamp;
      }
    }
    return undefined;
  }, [timeline]);
  const lastMessageRole = useMemo(() => {
    for (let i = timeline.length - 1; i >= 0; i--) {
      const item = timeline[i];
      if (item.type === "message" && (item.data as Message).role !== "system") {
        return (item.data as Message).role;
      }
    }
    return undefined;
  }, [timeline]);

  return {
    timeline,
    wfRunCardOwner,
    firstUnseenIndex,
    handoffsByIndex,
    handoffMeId,
    linkedPullRequests,
    transcriptOutcomes,
    latestMessageTimestamp,
    lastMessageRole,
  };
}
