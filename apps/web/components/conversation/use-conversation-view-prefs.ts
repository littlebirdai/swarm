import { useCallback, useRef, useState } from "react";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useInboxStore } from "../../store/inboxStore";
import {
  resolveSimpleView,
  resolveVisualStyle,
} from "../../store/slices/client-state-slice";
import {
  DENSITY_BY_CONVERSATION,
  defaultDensity,
} from "../../lib/conversationDensity";
import type { ConversationDensity, MessageFeedDensity } from "./types";

export interface ConversationViewPrefsInput {
  conversationId: string | undefined;
  stableConvKey: string | undefined;
  initialDensity: ConversationDensity | undefined;
  stickyPrompt: boolean;
}

export function useConversationViewPrefs({
  conversationId,
  stableConvKey,
  initialDensity,
  stickyPrompt,
}: ConversationViewPrefsInput) {
  "use no memo";
  const resolveDefaultDensity = useCallback(
    (): ConversationDensity => initialDensity ?? defaultDensity(),
    [initialDensity],
  );
  const [density, setDensityState] = useState<ConversationDensity>(
    resolveDefaultDensity,
  );
  const setDensity = useCallback(
    (d: ConversationDensity) => {
      setDensityState(d);
      if (conversationId) DENSITY_BY_CONVERSATION.set(conversationId, d);
    },
    [conversationId],
  );
  const simpleViewPref = useInboxStore((st) =>
    resolveSimpleView(st.clientState.ui),
  );
  const minimalStyle = useInboxStore(
    (st) => resolveVisualStyle(st.clientState.ui) === "minimal",
  );
  const showSessionContext = useInboxStore(
    (st) => st.clientState.ui?.show_session_context === true,
  );
  const stickyPrefDisabled = useInboxStore(
    (s) => s.clientState.ui?.sticky_headers_disabled ?? false,
  );
  const updateUI = useInboxStore((s) => s.updateClientUI);
  const stickyDisabled = stickyPrefDisabled || !stickyPrompt;
  const densityDefaultsRef = useRef({ conversationId, resolveDefaultDensity });
  useWatchEffect(() => {
    densityDefaultsRef.current = { conversationId, resolveDefaultDensity };
  });
  useWatchEffect(() => {
    const defaults = densityDefaultsRef.current;
    const id = defaults.conversationId;
    if (id && DENSITY_BY_CONVERSATION.has(id)) return;
    setDensityState(defaults.resolveDefaultDensity());
  }, [simpleViewPref]);

  const feedDensity: MessageFeedDensity =
    density === "condensed" || density === "compact" ? density : "full";
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const toggleGroup = useCallback((key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const [shownFeedDensity, setShownFeedDensity] = useState(feedDensity);
  if (shownFeedDensity !== feedDensity) {
    setShownFeedDensity(feedDensity);
    if (expandedGroups.size) setExpandedGroups(new Set());
  }
  const [diffExpanded, setDiffExpanded] = useState(false);
  const [showThinking, setShowThinking] = useState(false);

  const [trackedConvKey, setTrackedConvKey] = useState(stableConvKey);
  if (trackedConvKey !== stableConvKey) {
    setTrackedConvKey(stableConvKey);
    setDensityState(
      (conversationId && DENSITY_BY_CONVERSATION.get(conversationId)) ||
        resolveDefaultDensity(),
    );
    setExpandedGroups(new Set());
    setDiffExpanded(false);
    setShowThinking(false);
  }

  const toggleThinking = useCallback(() => setShowThinking((s) => !s), []);
  const toggleDiff = useCallback(() => setDiffExpanded((s) => !s), []);
  const toggleSessionContext = useCallback(() => {
    updateUI({ show_session_context: !showSessionContext });
  }, [showSessionContext, updateUI]);

  return {
    density,
    setDensity,
    simpleViewPref,
    minimalStyle,
    showSessionContext,
    stickyDisabled,
    updateUI,
    feedDensity,
    condensedFeed: feedDensity !== "full",
    foldTurns: feedDensity === "compact",
    expandedGroups,
    setExpandedGroups,
    toggleGroup,
    diffExpanded,
    setDiffExpanded,
    showThinking,
    setShowThinking,
    toggleThinking,
    toggleDiff,
    toggleSessionContext,
  };
}
