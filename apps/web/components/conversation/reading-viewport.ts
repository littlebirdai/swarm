import { type Virtualizer } from "@tanstack/react-virtual";
import { hasCoPresent } from "../../lib/composerPresence";
import { anchorFromRects } from "../../lib/follow";
import { useInboxStore } from "../../store/inboxStore";

type TranscriptVirtualizer = Virtualizer<HTMLDivElement, Element>;

// The virtualizer holds each mounted row by key; a selector walk over the
// feed per row per frame cost more than the boxes themselves.
export function mountedTranscriptRow(
  virtualizer: Pick<TranscriptVirtualizer, "elementsCache">,
  item: { key: string | number | bigint; index: number },
) {
  const node = virtualizer.elementsCache.get(item.key) as
    | HTMLElement
    | undefined;
  return node?.isConnected && node.dataset.index === String(item.index)
    ? node
    : null;
}

export function transcriptViewportRects(
  virtualizer: Pick<TranscriptVirtualizer, "elementsCache">,
  virtualItems: ReturnType<TranscriptVirtualizer["getVirtualItems"]>,
) {
  const rects = [];
  for (const v of virtualItems) {
    const domEl = mountedTranscriptRow(virtualizer, v);
    if (!domEl) continue;
    const r = domEl.getBoundingClientRect();
    rects.push({ index: v.index, top: r.top, bottom: r.bottom });
  }
  return rects;
}

export function publishReadingPosition(
  conversationId: string | undefined,
  ...rects: Parameters<typeof anchorFromRects>
) {
  const store = useInboxStore.getState();
  if (
    !conversationId ||
    (store.followedBy.length === 0 && !hasCoPresent(conversationId))
  )
    return;
  const anchor = anchorFromRects(...rects);
  store.setViewAnchor(anchor ? { conversationId, ...anchor } : null);
}

export function observeComposerBand(
  feed: HTMLElement | null,
  setHeight: (height: number) => void,
) {
  // The floating scroll buttons sit just above everything below the feed —
  // composer, pinned state panel, a docked decision card — so measure that
  // whole band (pane bottom minus feed bottom), not the composer alone.
  // The feed is the flex-1 column child, so any change in the band resizes
  // it; observing feed + pane catches every case.
  const pane = feed?.closest("main");
  if (!feed || !pane) return;
  const measure = () =>
    setHeight(
      Math.max(
        0,
        Math.round(
          pane.getBoundingClientRect().bottom -
            feed.getBoundingClientRect().bottom,
        ),
      ),
    );
  // Measured in the observer's first callback (after layout, before paint);
  // a read on mount laid out the conversation the mount had just changed.
  if (typeof ResizeObserver === "undefined") {
    measure();
    return;
  }
  const ro = new ResizeObserver(measure);
  ro.observe(feed);
  ro.observe(pane);
  return () => ro.disconnect();
}
