import { SupervisorBus } from "@codecast/edge-supervisor/effect";
import * as Layer from "effect/Layer";
import { TranscriptIngest } from "./effect";
import type { TranscriptIngestOptions } from "./types";

export function transcriptIngestServiceLayer(
  options: TranscriptIngestOptions = {},
) {
  return TranscriptIngest.layer(options).pipe(
    Layer.provideMerge(SupervisorBus.layer),
  );
}
