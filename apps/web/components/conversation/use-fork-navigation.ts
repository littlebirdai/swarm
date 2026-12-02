import { useCallback, useRef, useState } from "react";
import type { Virtualizer } from "@tanstack/react-virtual";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useMessageSelection } from "../../hooks/useMessageSelection";
import { usePaneShortcutAction } from "../../shortcuts";
import { useForkNavigationStore } from "../../store/forkNavigationStore";
import { isParkedDispatchError } from "../../store/mutativeMiddleware";
import { toastWriteError } from "../../lib/dispatch-binding";
import type { TimelineItem } from "./types";

const MAP_REOPEN_GUARD_MS = 600;

export interface ForkNavigationInput {
  timeline: TimelineItem[];
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  conversationId: string | undefined;
  conversationActive: boolean;
  stableConvKey: string | undefined;
  isOwner: boolean;
  effectiveIsOwner: boolean;
  convexConvId: Id<"conversations"> | undefined;
  forkHandler: ((messageUuid: string) => void) | undefined;
  handleForkFromMessage: (messageUuid: string) => void;
  convCommand: (
    convId: string,
    command: string,
    extraArgs?: Record<string, any>,
  ) => Promise<any>;
}

export function useForkNavigation({
  timeline,
  virtualizer,
  conversationId,
  conversationActive,
  stableConvKey,
  isOwner,
  effectiveIsOwner,
  convexConvId,
  forkHandler,
  handleForkFromMessage,
  convCommand,
}: ForkNavigationInput) {
  const forkSetSelectedIndex = useForkNavigationStore(
    (s) => s.setSelectedIndex,
  );
  const forkSelectionIdx = useForkNavigationStore((s) => s.selectedIndex);
  const [selectedMessageContent, setSelectedMessageContent] = useState<
    string | null
  >(null);
  const [selectedMessageUuid, setSelectedMessageUuid] = useState<string | null>(
    null,
  );
  const handleSelectMessage = useCallback(
    (uuid: string | null, content: string | null) => {
      setSelectedMessageUuid(uuid);
      setSelectedMessageContent(content);
    },
    [],
  );
  const handleClearSelection = useCallback(() => {
    forkSetSelectedIndex(null);
    setSelectedMessageContent(null);
    setSelectedMessageUuid(null);
  }, [forkSetSelectedIndex]);
  useWatchEffect(
    () => () => handleClearSelection(),
    [conversationId, handleClearSelection],
  );
  useMessageSelection({
    timeline,
    virtualizer,
    onForkFromMessage: forkHandler,
    onSelectMessage: handleSelectMessage,
    enabled: isOwner,
  });

  const [treePopoverOpen, setTreePopoverOpen] = useState(false);
  const [mapDrill, setMapDrill] = useState<string | null>(null);
  const mapClosedAtRef = useRef(0);
  const closeMap = useCallback(() => {
    mapClosedAtRef.current = Date.now();
    setTreePopoverOpen(false);
  }, []);
  useWatchEffect(() => {
    setTreePopoverOpen(false);
  }, [stableConvKey]);
  const handleOpenNavigator = useCallback(() => {
    if (!isOwner || !conversationId) return;
    if (Date.now() - mapClosedAtRef.current < MAP_REOPEN_GUARD_MS) return;
    setMapDrill(conversationId);
    setTreePopoverOpen(true);
  }, [isOwner, conversationId]);

  const handleRewindCurrent = useCallback(
    (messageUuid: string, indexFromEnd: number) => {
      if (!conversationId) return;
      handleForkFromMessage(messageUuid);
      if (effectiveIsOwner && conversationActive && convexConvId) {
        void convCommand(convexConvId, "rewindSession", {
          steps_back: indexFromEnd + 1,
        }).catch((err) => {
          if (isParkedDispatchError(err)) return;
          toastWriteError(err, "Failed to rewind session");
        });
      }
    },
    [
      handleForkFromMessage,
      conversationId,
      conversationActive,
      effectiveIsOwner,
      convCommand,
      convexConvId,
    ],
  );

  const toggleMap = useCallback(() => {
    if (!isOwner || forkSelectionIdx !== null) return;
    setMapDrill(null);
    setTreePopoverOpen((o) => !o);
  }, [isOwner, forkSelectionIdx]);
  usePaneShortcutAction(
    "conv.toggleTree",
    useCallback(() => {
      if (!isOwner || forkSelectionIdx !== null) return false;
      setMapDrill(null);
      setTreePopoverOpen((o) => !o);
      return true;
    }, [isOwner, forkSelectionIdx]),
  );

  return {
    forkSelectionIdx,
    selectedMessageContent,
    selectedMessageUuid,
    handleClearSelection,
    treePopoverOpen,
    mapDrill,
    closeMap,
    handleOpenNavigator,
    handleRewindCurrent,
    toggleMap,
  };
}
