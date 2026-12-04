// Re-export of the shared fence. The implementation moved to
// @swarm/fence/fence so the capability store, the task prompt
// Convex builds and `swarm task context` share ONE fence — the threat model and
// field notes are in that file's header and the git history of this one.
export { fenceForeignText, fenceUnlessBuiltin } from "@swarm/fence/fence";
