import { useCallback, useState } from "react";

export function useShareSelection(
  stableConvKey: string | undefined,
  isOwner: boolean,
) {
  const [shareSelectionMode, setShareSelectionMode] = useState(false);
  const [selectedMessageIds, setSelectedMessageIds] = useState<Set<string>>(
    new Set(),
  );
  const [trackedConvKey, setTrackedConvKey] = useState(stableConvKey);
  if (trackedConvKey !== stableConvKey) {
    setTrackedConvKey(stableConvKey);
    setShareSelectionMode(false);
    setSelectedMessageIds(new Set());
  }
  const handleStartShareSelection = useCallback((messageId: string) => {
    setShareSelectionMode(true);
    setSelectedMessageIds(new Set([messageId]));
  }, []);
  const handleToggleMessageSelection = useCallback((messageId: string) => {
    setSelectedMessageIds((prev) => {
      const next = new Set(prev);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  }, []);
  const handleCloseShareSelection = useCallback(() => {
    setShareSelectionMode(false);
    setSelectedMessageIds(new Set());
  }, []);
  return {
    shareSelectionMode,
    selectedMessageIds,
    startShareSelection: isOwner ? handleStartShareSelection : undefined,
    handleToggleMessageSelection,
    handleCloseShareSelection,
  };
}
