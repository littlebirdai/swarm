import { useCallback, useRef, useState } from "react";
import type { ConvexReactClient } from "convex/react";
import { api as typedApi } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import {
  instancesFromMatches,
  stepIndex,
  walkSearchPages,
  type MatchInstance,
  type PendingHit,
} from "../../lib/conversationSearch";
import { shareTokenArg } from "../../lib/shareTokenScope";

const api = typedApi as any;
const EMPTY_MATCH_INSTANCES: MatchInstance[] = [];

export type SearchStatus = "idle" | "searching" | "done" | "error";

export interface ActiveSearchHit {
  messageId: string;
  localIndex: number;
}

export interface ConversationSearchInput {
  convex: ConvexReactClient;
  convexConvId: Id<"conversations"> | undefined;
  propHighlightQuery: string | undefined;
  propClearHighlight: (() => void) | undefined;
}

export function useConversationSearch({
  convex,
  convexConvId,
  propHighlightQuery,
  propClearHighlight,
}: ConversationSearchInput) {
  const [matchInstances, setMatchInstances] = useState<MatchInstance[]>(
    EMPTY_MATCH_INSTANCES,
  );
  const [currentMatchIndex, setCurrentMatchIndex] = useState(0);
  const [searchStatus, setSearchStatus] = useState<SearchStatus>("idle");
  const pendingHitRef = useRef<PendingHit | null>(null);
  const [activeHit, setActiveHit] = useState<ActiveSearchHit | null>(null);
  const activationSeqRef = useRef(0);
  const [isLocalSearchOpen, setIsLocalSearchOpen] = useState(false);
  const [localSearchQuery, setLocalSearchQuery] = useState("");
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState("");
  const localSearchInputRef = useRef<HTMLInputElement>(null);
  useWatchEffect(() => {
    if (!localSearchQuery) {
      setDebouncedSearchQuery("");
      return;
    }
    const timer = setTimeout(
      () => setDebouncedSearchQuery(localSearchQuery),
      300,
    );
    return () => clearTimeout(timer);
  }, [localSearchQuery]);
  const highlightQuery = isLocalSearchOpen
    ? debouncedSearchQuery || undefined
    : propHighlightQuery;
  const onClearHighlight = useCallback(() => {
    if (isLocalSearchOpen) {
      setIsLocalSearchOpen(false);
      setLocalSearchQuery("");
      setDebouncedSearchQuery("");
    } else {
      propClearHighlight?.();
    }
  }, [isLocalSearchOpen, propClearHighlight]);

  const showLocalSearch = useCallback(() => {
    setIsLocalSearchOpen(true);
    setLocalSearchQuery("");
    setTimeout(() => localSearchInputRef.current?.focus(), 0);
  }, []);

  const [activationTick, setActivationTick] = useState(0);
  const navigateToHit = useCallback(
    (index: number, dir: 1 | -1, instances: MatchInstance[]) => {
      const target = instances[index];
      if (!target) return;
      setCurrentMatchIndex(index);
      pendingHitRef.current = {
        ...target,
        dir,
        startedAt: Date.now(),
        jumped: false,
        skipped: 0,
      };
      setActivationTick((t) => t + 1);
    },
    [],
  );
  const goToNextMatch = useCallback(() => {
    if (matchInstances.length === 0) return;
    navigateToHit(
      stepIndex(currentMatchIndex, 1, matchInstances.length),
      1,
      matchInstances,
    );
  }, [matchInstances, currentMatchIndex, navigateToHit]);
  const goToPrevMatch = useCallback(() => {
    if (matchInstances.length === 0) return;
    navigateToHit(
      stepIndex(currentMatchIndex, -1, matchInstances.length),
      -1,
      matchInstances,
    );
  }, [matchInstances, currentMatchIndex, navigateToHit]);

  const cleanedHighlight = highlightQuery?.trim();
  const searchGenRef = useRef(0);
  useWatchEffect(() => {
    const gen = ++searchGenRef.current;
    pendingHitRef.current = null;
    setActiveHit(null);
    setMatchInstances(EMPTY_MATCH_INSTANCES);
    setCurrentMatchIndex(0);
    if (!convexConvId || !cleanedHighlight) {
      setSearchStatus("idle");
      return;
    }
    setSearchStatus("searching");
    const progress = { shown: false };
    walkSearchPages(
      (after) =>
        convex.query(api.messages.findAllMessagesByContent, {
          conversation_id: convexConvId,
          search_term: cleanedHighlight,
          after_ts: after,
          ...shareTokenArg(convexConvId),
        }),
      (all, done) => {
        const instances = instancesFromMatches(all);
        setMatchInstances(instances);
        if (done) setSearchStatus("done");
        if (!progress.shown && instances.length > 0) {
          progress.shown = true;
          navigateToHit(0, 1, instances);
        }
      },
      () => gen !== searchGenRef.current,
    ).catch((err: unknown) => {
      if (gen !== searchGenRef.current) return;
      console.warn("[ConversationView] conversation search failed", {
        conversationId: convexConvId,
        err,
      });
      setSearchStatus("error");
    });
  }, [convexConvId, cleanedHighlight, convex, navigateToHit]);

  const resetSearch = () => {
    setMatchInstances(EMPTY_MATCH_INSTANCES);
    setCurrentMatchIndex(0);
    setSearchStatus("idle");
    pendingHitRef.current = null;
    setActiveHit(null);
    setIsLocalSearchOpen(false);
    setLocalSearchQuery("");
    setDebouncedSearchQuery("");
  };

  return {
    highlightQuery,
    onClearHighlight,
    matchInstances,
    currentMatchIndex,
    setCurrentMatchIndex,
    searchStatus,
    pendingHitRef,
    activeHit,
    setActiveHit,
    activationSeqRef,
    activationTick,
    isLocalSearchOpen,
    localSearchQuery,
    setLocalSearchQuery,
    localSearchInputRef,
    showLocalSearch,
    goToNextMatch,
    goToPrevMatch,
    resetSearch,
  };
}
