import { useCallback, useMemo, useRef, useState, type RefObject } from "react";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { forkFamilyOf } from "../../hooks/useForkTree";
import { cssZoomOf } from "../../lib/cssZoom";
import { useInboxStore, type ForkChild } from "../../store/inboxStore";
import { canAnchorForkChips, isHiddenStubMessage } from "./classify";
import type { BranchAnchor } from "./use-transcript-scroll-controller";
import type { ConversationData, Message } from "./types";

const BRANCH_SWITCH_TIMEOUT_MS = 8000;
const DEFAULT_ANCHOR_OFFSET = 96;

export interface ForkBranchesInput {
  conversation: ConversationData | null | undefined;
  containerRef: RefObject<HTMLDivElement | null>;
  timelineRef: RefObject<any[]>;
}

function parentForkSeed(conversation: ConversationData): ForkChild[] {
  const ffd = conversation.forked_from_details;
  if (!ffd?.conversation_id) return [];
  return [
    {
      _id: ffd.conversation_id.toString(),
      title: ffd.title || "Parent session",
      inbox_dismissed_at: ffd.inbox_dismissed_at,
      inbox_stashed_at: ffd.inbox_stashed_at,
      inbox_killed_at: ffd.inbox_killed_at,
      inbox_pinned_at: ffd.inbox_pinned_at,
    } as ForkChild,
  ];
}

function anchorOffsetFor(
  container: HTMLDivElement | null,
  anchorIdx: number,
): number {
  if (!container) return DEFAULT_ANCHOR_OFFSET;
  const el = container.querySelector(`[data-index="${anchorIdx}"]`);
  if (!el) return DEFAULT_ANCHOR_OFFSET;
  const rect = el.getBoundingClientRect();
  const raw =
    (rect.top - container.getBoundingClientRect().top) / cssZoomOf(container);
  return Math.min(
    Math.max(raw, Math.min(80 - (el as HTMLElement).offsetHeight, 0)),
    Math.max(container.clientHeight - 160, 0),
  );
}

export function useForkBranches({
  conversation,
  containerRef,
  timelineRef,
}: ForkBranchesInput) {
  const navigateToSession = useInboxStore((s) => s.navigateToSession);
  const optimisticForkChildren = useInboxStore((s) => s.optimisticForkChildren);
  const pruneOptimisticForks = useInboxStore((s) => s.pruneOptimisticForks);
  const preloadForkSessions = useInboxStore((s) => s.preloadForkSessions);

  const conversationId = conversation?._id;
  const forkedFrom = conversation?.forked_from;
  const forkChildren = conversation?.fork_children;
  const forkSiblings = conversation?.fork_siblings;
  const forkedFromDetails = conversation?.forked_from_details;
  const conversationMessages = conversation?.messages;

  const forkPointMap = useMemo(() => {
    const map: Record<string, Array<ForkChild>> = {};
    const reanchor: Record<string, string> = {};
    let lastVisibleUuid: string | undefined;
    for (const m of (conversationMessages || []) as Message[]) {
      if (!m.message_uuid) continue;
      if (isHiddenStubMessage(m)) {
        if (lastVisibleUuid) reanchor[m.message_uuid] = lastVisibleUuid;
      } else if (canAnchorForkChips(m)) {
        lastVisibleUuid = m.message_uuid;
      }
    }
    const thisId = conversationId?.toString();
    const parentId = forkedFrom?.toString();
    const allForks: ForkChild[] = [
      ...(forkChildren || []).map(
        (f) => ({ ...f, origin_id: thisId }) as ForkChild,
      ),
      ...(forkSiblings || []).map(
        (f) => ({ ...f, origin_id: parentId }) as ForkChild,
      ),
      ...optimisticForkChildren,
    ];
    const seen = new Set<string>();
    for (const fork of allForks) {
      if (seen.has(fork._id)) continue;
      seen.add(fork._id);
      if (fork.parent_message_uuid) {
        const anchor =
          reanchor[fork.parent_message_uuid] ?? fork.parent_message_uuid;
        if (!map[anchor]) map[anchor] = [];
        map[anchor].push(fork);
      }
    }
    return map;
  }, [
    conversationId,
    forkedFrom,
    forkChildren,
    forkSiblings,
    conversationMessages,
    optimisticForkChildren,
  ]);

  useWatchEffect(() => {
    if (!forkChildren) return;
    const serverIds = new Set(forkChildren.map((f) => f._id));
    pruneOptimisticForks(serverIds);
  }, [forkChildren, pruneOptimisticForks]);

  useWatchEffect(() => {
    if (forkChildren?.length) {
      preloadForkSessions(
        forkChildren as ForkChild[],
        conversationId?.toString(),
      );
    }
    if (forkSiblings?.length) {
      preloadForkSessions(forkSiblings as ForkChild[], forkedFrom?.toString());
    }
    if (forkedFromDetails?.conversation_id) {
      preloadForkSessions(
        parentForkSeed({
          forked_from_details: forkedFromDetails,
        } as ConversationData),
      );
    }
  }, [
    forkChildren,
    forkSiblings,
    forkedFromDetails,
    conversationId,
    forkedFrom,
    preloadForkSessions,
  ]);

  const activeBranchId = forkedFrom
    ? (conversationId?.toString() ?? null)
    : null;

  const branchAnchorRef = useRef<BranchAnchor | null>(null);
  const [loadingBranchId, setLoadingBranchId] = useState<string | null>(null);

  const handleBranchSwitch = useCallback(
    (messageUuid: string, convId: string | null) => {
      let targetId: string | undefined;
      if (convId === null) {
        if (forkedFrom) targetId = forkedFrom.toString();
      } else {
        targetId = convId;
      }
      if (!targetId) return;
      if (targetId === conversationId?.toString()) return;
      branchAnchorRef.current = null;
      const tl = timelineRef.current;
      const anchorIdx = tl.findIndex(
        (it) => it.type === "message" && it.data?.message_uuid === messageUuid,
      );
      if (anchorIdx >= 0 && conversationId) {
        branchAnchorRef.current = {
          sourceId: conversationId.toString(),
          targetId,
          messageUuid,
          timestamp: tl[anchorIdx].data.timestamp,
          offset: anchorOffsetFor(containerRef.current, anchorIdx),
          at: Date.now(),
          jumped: false,
        };
      }
      if (!useInboxStore.getState().sessions[targetId]) {
        if (convId === null) {
          const seed = parentForkSeed({
            forked_from_details: forkedFromDetails,
          } as ConversationData);
          if (seed.length) preloadForkSessions(seed);
        } else {
          const child = (forkChildren || []).find((f) => f._id === targetId);
          const sibling = child
            ? undefined
            : (forkSiblings || []).find((f) => f._id === targetId);
          if (child)
            preloadForkSessions(
              [child as ForkChild],
              conversationId?.toString(),
            );
          else if (sibling)
            preloadForkSessions([sibling as ForkChild], forkedFrom?.toString());
        }
      }
      setLoadingBranchId(convId === null ? "main" : targetId);
      navigateToSession(targetId);
    },
    [
      forkedFrom,
      conversationId,
      forkChildren,
      forkSiblings,
      forkedFromDetails,
      navigateToSession,
      preloadForkSessions,
      timelineRef,
      containerRef,
    ],
  );

  useWatchEffect(() => {
    setLoadingBranchId(null);
  }, [conversationId]);
  useWatchEffect(() => {
    if (!loadingBranchId) return;
    const t = setTimeout(
      () => setLoadingBranchId(null),
      BRANCH_SWITCH_TIMEOUT_MS,
    );
    return () => clearTimeout(t);
  }, [loadingBranchId]);

  const handleTreeSwitchConversation = useCallback(
    (convId: string) => {
      if (convId === conversationId?.toString()) return;
      navigateToSession(convId);
    },
    [conversationId, navigateToSession],
  );

  const agentType = conversation?.agent_type;
  const sessionId = conversation?.session_id;
  const hasConversation = !!conversation;
  const forkFamily = useMemo(
    () =>
      hasConversation
        ? forkFamilyOf({
            forked_from: forkedFrom,
            fork_children: forkChildren,
            fork_siblings: forkSiblings,
            agent_type: agentType,
            session_id: sessionId,
          })
        : null,
    [
      hasConversation,
      forkedFrom,
      forkChildren,
      forkSiblings,
      agentType,
      sessionId,
    ],
  );

  return {
    navigateToSession,
    forkPointMap,
    activeBranchId,
    loadingBranchId,
    branchAnchorRef,
    handleBranchSwitch,
    handleTreeSwitchConversation,
    forkFamily,
  };
}
