import {
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  RevealInBandCtx,
  useHostsReveal,
  useRevealAncestryWith,
} from "../../lib/revealHost";

export interface RevealBandInput {
  conversationId: string | undefined;
  hasDraft: boolean;
  headerRef: RefObject<HTMLElement | null>;
  messageInputRef: RefObject<HTMLDivElement | null>;
}

export function useRevealBand({
  conversationId,
  hasDraft,
  headerRef,
  messageInputRef,
}: RevealBandInput) {
  const revealAncestry = useRevealAncestryWith(conversationId ?? "");
  const inRevealBand = useContext(RevealInBandCtx);
  const [bandComposerOpen, setBandComposerOpen] = useState(() => hasDraft);
  const focusBandComposerRef = useRef(false);
  const handleOpenBandComposer = useCallback(() => {
    focusBandComposerRef.current = true;
    setBandComposerOpen(true);
  }, []);
  useLayoutEffect(() => {
    if (!bandComposerOpen || !focusBandComposerRef.current) return;
    focusBandComposerRef.current = false;
    messageInputRef.current?.querySelector("textarea")?.focus();
  }, [bandComposerOpen, messageInputRef]);
  const hostingReveal = useHostsReveal(
    headerRef,
    "[data-cc-conversation]",
    conversationId,
  );
  return {
    revealAncestry,
    inRevealBand,
    bandComposerOpen,
    handleOpenBandComposer,
    hostingReveal,
  };
}
