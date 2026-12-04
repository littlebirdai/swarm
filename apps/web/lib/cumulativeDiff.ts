// The folding now lives in @swarm/diff so `swarm diff` draws the same
// tree; re-exported here to keep the web import paths.
export {
  computeCumulativeDiff,
  getCumulativeDiffForFile,
  type CumulativeDiff,
} from "@swarm/diff";
