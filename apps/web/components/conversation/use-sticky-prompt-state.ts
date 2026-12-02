import { useCallback, useState, type RefObject } from "react";
import type { StickyMessage } from "./conversation-sticky-prompt";

export interface StickyPromptStateInput {
  stableConvKey: string | undefined;
  stickyDisabled: boolean;
  updateUI: (patch: { sticky_headers_disabled: boolean }) => void;
  dismissedStickyIdsRef: RefObject<Set<string>>;
}

function sameSticky(prev: StickyMessage | null, val: StickyMessage | null) {
  if (prev === val) return true;
  if (prev === null || val === null) return false;
  return (
    prev.index === val.index &&
    prev.id === val.id &&
    prev.content === val.content
  );
}

export function useStickyPromptState({
  stableConvKey,
  stickyDisabled,
  updateUI,
  dismissedStickyIdsRef,
}: StickyPromptStateInput) {
  const [stickyMsgVisible, setStickyMsgVisible] = useState(false);
  const [trackedConvKey, setTrackedConvKey] = useState(stableConvKey);
  if (trackedConvKey !== stableConvKey) {
    setTrackedConvKey(stableConvKey);
    setStickyMsgVisible(false);
  }
  const [activeStickyMsg, setActiveStickyMsgRaw] =
    useState<StickyMessage | null>(null);
  const [navigatorCurrentId, setNavigatorCurrentId] = useState<string | null>(
    null,
  );
  const setActiveStickyMsg = useCallback((val: StickyMessage | null) => {
    setActiveStickyMsgRaw((prev) => (sameSticky(prev, val) ? prev : val));
  }, []);
  const toggleStickyHeaders = useCallback(() => {
    const next = !stickyDisabled;
    updateUI({ sticky_headers_disabled: next });
    if (next) {
      setStickyMsgVisible(false);
      setActiveStickyMsg(null);
    }
  }, [stickyDisabled, updateUI, setActiveStickyMsg]);
  const handleDismissStickyPrompt = useCallback(
    (id: string) => {
      dismissedStickyIdsRef.current.add(id);
      setStickyMsgVisible(false);
      setActiveStickyMsg(null);
    },
    [setActiveStickyMsg, dismissedStickyIdsRef],
  );
  return {
    stickyMsgVisible,
    setStickyMsgVisible,
    activeStickyMsg,
    setActiveStickyMsg,
    navigatorCurrentId,
    setNavigatorCurrentId,
    toggleStickyHeaders,
    handleDismissStickyPrompt,
  };
}
