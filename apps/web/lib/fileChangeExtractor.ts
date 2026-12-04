// The extractor and FileChange type now live in @swarm/convex/convex/fileChanges
// so the exact same logic materializes changes server-side at message ingest.
// Re-exported here to preserve existing web import paths.
export * from "@swarm/convex/convex/fileChanges/extractor";
