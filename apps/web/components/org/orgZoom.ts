// Semantic zoom on the org canvas (docs/architecture/org-staffing.md S37): one
// picture read like a map. The canvas zoom picks how much each card says, in
// three levels. Each level is laid out at its own card sizes, so no level
// leaves room it does not use; when the zoom crosses a stop the cards slide
// to the new layout around the one under the pointer (orgViewport.bandOrigin).
import { createContext, useContext } from "react";
import { useStore } from "@xyflow/react";
import {
  zoomLevelOf,
  type ZoomLevel,
} from "@codecast/client-models/org/org-zoom-level";

export * from "@codecast/client-models/org/org-zoom-level";

/** A chart that keeps one layout at every zoom (the people chart) pins its
 *  cards' level here; zooming it scales the picture and the text keeps itself
 *  readable (zoomText), so nothing reflows under the pointer. */
export const PinnedZoomLevel = createContext<ZoomLevel | null>(null);

/** The level the canvas is at, unless the chart pinned one. The selector
 *  returns the level, not the zoom, so a card re-renders when it crosses a
 *  stop and never on a zoom tick. */
export function useZoomLevel(): ZoomLevel {
  const pinned = useContext(PinnedZoomLevel);
  const live = useStore((s) => zoomLevelOf(s.transform[2]));
  return pinned ?? live;
}
