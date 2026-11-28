import { SupervisorBus } from "@codecast/edge-supervisor/effect";
import * as Layer from "effect/Layer";
import { transcriptIngestBridgeLayer } from "./bridge";
import { TranscriptIngest } from "./effect";
import type { TranscriptIngestOptions } from "./types";

export function transcriptIngestServiceLayer(
  options: TranscriptIngestOptions = {},
) {
  const { uplink, bridgeLimits, commandLimits, host } = options;
  return transcriptIngestBridgeLayer(uplink, bridgeLimits).pipe(
    Layer.provideMerge(TranscriptIngest.layer({ host, commandLimits })),
    Layer.provideMerge(SupervisorBus.layer),
  );
}
