// A repo's pipeline as the data layer publishes it (docs/architecture/pipeline.md PL1 to PL6), and as the store holds it.
export type {
  Pipeline,
  PipelineFlow,
  PipelineOwn,
  PipelineStation,
  PipelineTarget,
  PipelineWho,
} from "@swarm/deploys/pipeline";
import type { Pipeline } from "@swarm/deploys/pipeline";

/** A pipeline as the store holds it: the server's row, keyed by its Convex id, in its team's workspace. */
export type PipelineRow = Pipeline & { _id: string; workspace: string };
