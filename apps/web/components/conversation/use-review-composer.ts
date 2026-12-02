import { useCallback, useMemo, useRef, useState, type RefObject } from "react";
import type { Virtualizer } from "@tanstack/react-virtual";
import { useReviewNavigation } from "../../hooks/useReviewNavigation";
import { quoteToComposer, submitReview } from "../../lib/reviewActions";

type Populate = (text: string, opts?: { append?: boolean }) => void;

export interface ReviewComposerInput {
  conversationId: string | undefined;
  containerRef: RefObject<HTMLDivElement | null>;
  stickyElRef: RefObject<HTMLDivElement | null>;
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  populateInputRef: RefObject<Populate | null>;
  scrollToMessageById: (messageId: string) => void;
  setUserScrolled: (v: boolean) => void;
}

export function useReviewComposer({
  conversationId,
  containerRef,
  stickyElRef,
  virtualizer,
  populateInputRef,
  scrollToMessageById,
  setUserScrolled,
}: ReviewComposerInput) {
  const onReviewNavigate = useCallback(
    () => setUserScrolled(true),
    [setUserScrolled],
  );
  const reviewNavigation = useReviewNavigation(
    containerRef,
    virtualizer,
    scrollToMessageById,
    onReviewNavigate,
    stickyElRef,
  );
  const composerSendRef = useRef<(() => void) | null>(null);
  const [composerCanSend, setComposerCanSend] = useState(false);
  const attachSend = useCallback((send: (() => void) | null) => {
    composerSendRef.current = send;
    setComposerCanSend(!!send);
  }, []);
  return useMemo(() => {
    const populate: Populate = (t, o) => populateInputRef.current?.(t, o);
    return {
      quote: (text: string) => quoteToComposer(text, populate),
      populate,
      submit: () => submitReview(conversationId ?? "", populate),
      conversationId,
      canSend: composerCanSend,
      ...(composerCanSend ? { send: () => composerSendRef.current?.() } : {}),
      attachSend,
      ...reviewNavigation,
    };
  }, [
    conversationId,
    reviewNavigation,
    composerCanSend,
    attachSend,
    populateInputRef,
  ]);
}
