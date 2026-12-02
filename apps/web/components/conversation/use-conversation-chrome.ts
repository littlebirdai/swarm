import { useCallback, useRef, useState, type RefObject } from "react";
import { useMountEffect } from "../../hooks/useMountEffect";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { setupDesktopDrag, desktopHeaderClass } from "../../lib/desktop";
import { observeComposerBand } from "./reading-viewport";

const DEFAULT_HEADER_HEIGHT = 32;

export interface ConversationChromeInput {
  headerRef: RefObject<HTMLElement | null>;
  containerRef: RefObject<HTMLDivElement | null>;
  stickyElRef: RefObject<HTMLDivElement | null>;
  stickyHeightRef: RefObject<number>;
  stickyMsgVisible: boolean;
  activeStickyId: string | undefined;
  lastScrollTopRef: RefObject<number>;
  isNearBottomRef: RefObject<boolean>;
  scrollToBottomFnRef: RefObject<() => void>;
  setUserScrolled: (v: boolean) => void;
}

export function useConversationChrome({
  headerRef,
  containerRef,
  stickyElRef,
  stickyHeightRef,
  stickyMsgVisible,
  activeStickyId,
  lastScrollTopRef,
  isNearBottomRef,
  scrollToBottomFnRef,
  setUserScrolled,
}: ConversationChromeInput) {
  const [headerHeight, setHeaderHeight] = useState(DEFAULT_HEADER_HEIGHT);
  const [messageInputHeight, setMessageInputHeight] = useState(0);

  const bindHeader = useCallback(
    (el: HTMLElement | null) => {
      headerRef.current = el;
      if (!el) return;
      if (typeof ResizeObserver === "undefined") {
        setHeaderHeight(el.getBoundingClientRect().height);
        return;
      }
      const ro = new ResizeObserver((entries) => {
        const box = entries[entries.length - 1]?.borderBoxSize?.[0];
        setHeaderHeight(
          box ? box.blockSize : el.getBoundingClientRect().height,
        );
      });
      ro.observe(el, { box: "border-box" });
      return () => ro.disconnect();
    },
    [headerRef],
  );

  const [deskClass, setDeskClass] = useState("");
  useMountEffect(() => {
    setDeskClass(desktopHeaderClass());
  });
  useWatchEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    return setupDesktopDrag(el);
  }, [deskClass, headerRef]);
  useMountEffect(() =>
    observeComposerBand(containerRef.current, setMessageInputHeight),
  );

  useWatchEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const el = stickyElRef.current;
    if (!stickyMsgVisible || !el) {
      header.style.setProperty("--conv-sticky-h", "0px");
      return;
    }
    const ro = new ResizeObserver((entries) => {
      const box = entries[entries.length - 1]?.borderBoxSize?.[0];
      const h = Math.round(box ? box.blockSize : el.offsetHeight);
      stickyHeightRef.current = h;
      header.style.setProperty("--conv-sticky-h", `${h}px`);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [
    stickyMsgVisible,
    activeStickyId,
    headerRef,
    stickyElRef,
    stickyHeightRef,
  ]);

  const hiddenFreezeRef = useRef<{ scrollTop: number; pinned: boolean } | null>(
    null,
  );
  useMountEffect(() => {
    const sc = containerRef.current;
    if (!sc) return;
    const seen = { height: sc.clientHeight };
    const ro = new ResizeObserver(() => {
      const h = sc.clientHeight;
      if (h === 0 && seen.height > 0) {
        hiddenFreezeRef.current = {
          scrollTop: lastScrollTopRef.current,
          pinned: isNearBottomRef.current,
        };
      } else if (h > 0 && seen.height === 0 && hiddenFreezeRef.current) {
        const frozen = hiddenFreezeRef.current;
        hiddenFreezeRef.current = null;
        if (frozen.pinned) {
          scrollToBottomFnRef.current();
        } else {
          setUserScrolled(true);
          const reassert = () => {
            if (Math.abs(sc.scrollTop - frozen.scrollTop) > 1)
              sc.scrollTop = frozen.scrollTop;
          };
          reassert();
          requestAnimationFrame(reassert);
          setTimeout(reassert, 80);
        }
      }
      seen.height = h;
    });
    ro.observe(sc);
    return () => ro.disconnect();
  });

  return { headerHeight, messageInputHeight, bindHeader, deskClass };
}
