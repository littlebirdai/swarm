import { useState } from "react";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import {
  loadShippedStations,
  shippedStations,
  type FlowStations,
} from "@codecast/client-models/line/flow-stations";

export * from "@codecast/client-models/line/flow-stations";

type FlowLike = {
  slug: string;
  where: "shipped" | "pushed" | "team" | "repo";
  stationDetails?: FlowStations | null;
};

/** A flow's stations: at once for a pushed flow, after one load for a shipped one (undefined until then). */
export function useFlowStations(
  flow: FlowLike | null,
  enabled = true,
): FlowStations | undefined {
  const isShipped = flow?.where === "shipped";
  const [, rerender] = useState(0);
  useWatchEffect(() => {
    if (!enabled || !isShipped || shippedStations()) return;
    let live = true;
    void loadShippedStations().then(() => live && rerender((n) => n + 1));
    return () => {
      live = false;
    };
  }, [enabled, isShipped]);
  if (!flow) return undefined;
  if (!isShipped) return flow.stationDetails ?? {};
  const shipped = shippedStations();
  return shipped ? (shipped[flow.slug] ?? {}) : undefined;
}
