import { FLOW_SYNC_COLLECTIONS } from "./clientSyncRegistry.flows";
import type { ClientSyncRegistryEntry } from "./clientSyncRegistry";

export const LINE_SYNC_COLLECTIONS = {
  signals: {
    persistence: { kind: "collection", key: "signals", idKind: "convex" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["signals.webList", "signals.forTask"],
  },
  // The line workspace (line-workspace.md LW2, LW4). Labels: a person's
  // verdict on one decision a step made, one per person per decision. The
  // workspace's labels are one complete answer, so a snapshot; a label is
  // painted at once by labelDecision as a stub keyed by its natural key
  // (run:node:user), which the server row supersedes.
  lineLabels: {
    persistence: { kind: "collection", key: "lineLabels", idKind: "convex" },
    hydration: { phase: "deferred" },
    localFirst: true,
    indexes: "_id, run_id",
    sync: { altKey: "key" },
    unprotectedFields: ["at"],
    feeds: ["lineWorkspace.labels"],
  },
  // What a station was handed (its session's first message), read when a
  // decision is opened, one row per station session. Delta: each opened
  // station overlays its own row.
  stationInputs: {
    persistence: { kind: "collection", key: "stationInputs", idKind: "convex" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["lineWorkspace.stationInput"],
  },
  // A project's causes' occurrences over the history window, one row per
  // cause (the Timeline's series; `signals` keeps two weeks with their
  // words), and the deploys codecast knows of for the project. Both are fed
  // per project, so delta: one project's feed never prunes another's rows.
  lineOccurrences: {
    persistence: {
      kind: "collection",
      key: "lineOccurrences",
      idKind: "convex",
    },
    hydration: { phase: "deferred" },
    indexes: "_id, project_id",
    sync: { isDelta: true, deepFields: ["observed", "reopened", "sources"] },
    feeds: ["lineWorkspace.occurrences"],
  },
  // Every settled line card on a project's causes, answered by anyone (the
  // card's words and answer, never its body): what each attempt proposed. An
  // open card lives in sessionDecisions, fed the team's open line decisions.
  // Per project, so delta.
  lineCards: {
    persistence: { kind: "collection", key: "lineCards", idKind: "convex" },
    hydration: { phase: "deferred" },
    indexes: "_id, project_id",
    sync: { isDelta: true, deepFields: ["card", "options"] },
    feeds: ["lineWorkspace.cards"],
  },
  // Deploy objects (deploys.md): one row per project a deploy belongs to.
  // Deploy on the Deploys view paints a stub keyed by client_key, which the
  // server row supersedes.
  lineDeploys: {
    persistence: { kind: "collection", key: "lineDeploys", idKind: "convex" },
    hydration: { phase: "deferred" },
    indexes: "_id, project_id",
    sync: {
      isDelta: true,
      altKey: "client_key",
      deepFields: ["carries", "after", "commits"],
    },
    feeds: ["lineWorkspace.deploys"],
  },
  // A team's deploy targets (deploys.md DP10 to DP12): one row per repository
  // and target, its config and the commits on main waiting to go out there,
  // grouped by the session that wrote them. Its deploys live in teamDeploys.
  deployTargets: {
    persistence: {
      kind: "collection",
      key: "deployTargets",
      idKind: "synthetic",
    },
    hydration: { phase: "deferred" },
    indexes: "_id, workspace",
    sync: {
      isDelta: true,
      deepFields: ["queue", "paths", "live_reader", "last_read"],
    },
    feeds: ["deployTargets.view"],
  },
  // Every deploy of a team's targets the Deploys page shows: live, going out,
  // history, each once, with the sessions whose commits it carried. A press of
  // Deploy, Redeploy or Roll back paints a stub keyed by client_key, which the
  // server row supersedes.
  teamDeploys: {
    persistence: { kind: "collection", key: "teamDeploys", idKind: "convex" },
    hydration: { phase: "deferred" },
    indexes: "_id, workspace",
    sync: {
      isDelta: true,
      altKey: "client_key",
      deepFields: ["sessions", "steps", "tasks"],
    },
    feeds: ["deployTargets.view", "deployRefs.recentForTeam"],
  },
  // Each repository's pipeline (pipeline.md PL6, packages/deploys/src/pipeline.ts): its
  // change and release flows as its checkout resolves them, one row per
  // repository keyed by it, published beside its deploy targets. Delta, as
  // deployTargets: one team's feed must not drop another team's rows.
  pipelines: {
    persistence: { kind: "collection", key: "pipelines", idKind: "convex" },
    hydration: { phase: "deferred" },
    indexes: "_id, workspace",
    sync: { isDelta: true, deepFields: ["change", "release"] },
    feeds: ["pipelines.forTeam"],
  },
  // Every device's checkouts of a team's repositories (ct-98780,
  // packages/machines/src/checkouts.ts): ahead/behind, uncommitted work by session, the
  // level sweep's state. One row per device and path; the feed returns a
  // team's whole set.
  checkouts: {
    persistence: { kind: "collection", key: "checkouts", idKind: "convex" },
    hydration: { phase: "deferred" },
    indexes: "_id, workspace",
    sync: { isDelta: true, deepFields: ["uncommitted", "level"] },
    feeds: ["checkouts.forTeam"],
    // A person's ask on a stuck checkout (lineSlice askCheckout) paints its told until the server's row carries it.
    localFirst: true,
  },
  // How far a merged pull request or a main commit has gone toward production
  // (deploys.md DP16), keyed by its `owner/repo#N`, `owner/repo@sha` or a bare
  // full sha (a landed run's commit, for its session's inbox card). Each pill
  // that names one feeds its own row, so delta.
  deployReach: {
    persistence: {
      kind: "collection",
      key: "deployReach",
      idKind: "synthetic",
    },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["targets"] },
    feeds: ["deployReach.get", "deployReach.many"],
  },
  // The names a push put on its target and took off it (deploys.get `adds`,
  // `drops`, up to 500 each), keyed by the deploy's id: what an opened deploy
  // draws. A teamDeploys row carries only their counts. A row exists only for
  // a deploy a surface opened, fed by that surface (hooks/useDeployDetail) and
  // capped like the detail collections (lib/detailRows). `deploys.get` is not
  // listed as a feed: it answers a whole deploy, which pills read for more
  // than the names.
  deployDetails: {
    persistence: { kind: "collection", key: "deployDetails", idKind: "convex" },
    hydration: { phase: "deferred", onRead: true },
    sync: { isDelta: true, deepFields: ["adds", "drops"] },
  },
  // The flows view's collections (live flows, session flows) live beside this file.
  ...FLOW_SYNC_COLLECTIONS,
  // Everything that entered a workspace's line, one row per event (convex
  // lineTimeline.page): a moment, a judge's read, a finding, a problem opened or
  // merged or closed, an error, a replay, a run and its stations, a deploy. A
  // derived read model like lineOccurrences: each event names the rows it
  // touches and the web resolves them live. Polled and paged, never
  // subscribed (its reads churn with every finding), so delta.
  lineTimeline: {
    persistence: {
      kind: "collection",
      key: "lineTimeline",
      idKind: "synthetic",
    },
    hydration: { phase: "deferred" },
    indexes: "_id, at",
    sync: { isDelta: true },
    feeds: ["lineTimeline.page"],
  },
  // Every session the viewer owns, as a small directory the ⌘K palette
  // searches on the device (convex sessionIndex.page): title, what it began
  // as, its summary and project, when it last moved. The sessions cache keeps
  // about a month; this keeps them all, a few hundred bytes each. Paged,
  // never subscribed (the range spans every running session's heartbeat), so
  // delta. Rows the sessions cache also holds are read from there first.
  sessionIndex: {
    persistence: { kind: "collection", key: "sessionIndex", idKind: "convex" },
    hydration: { phase: "deferred" },
    sync: { isDelta: true },
    feeds: ["sessionIndex.page"],
  },
  // Try (line-workspace.md LW4): one row per case of a try, a step's edited
  // prompt run on a past case on the graph's machine. tryStep paints the
  // cases queued under their natural key (try:run), which the server rows
  // supersede; the daemon's reports move them. Per project, so delta.
  lineTries: {
    persistence: { kind: "collection", key: "lineTries", idKind: "convex" },
    hydration: { phase: "deferred" },
    localFirst: true,
    indexes: "_id, project_id",
    sync: {
      isDelta: true,
      altKey: "key",
      deepFields: ["old", "new", "refused", "pickup"],
    },
    feeds: ["lineActions.tries"],
  },
  // Every version of a pushed graph (each save is one), per drawn graph, and
  // whether the viewer can edit and try it (and on which machine, or why
  // not), keyed by the drawn graph's id. Delta: each graph feeds its own.
  lineGraphVersions: {
    persistence: {
      kind: "collection",
      key: "lineGraphVersions",
      idKind: "convex",
    },
    hydration: { phase: "deferred" },
    indexes: "_id, workflow_id",
    sync: { isDelta: true, deepFields: ["nodes", "changed"] },
    feeds: ["lineActions.versions"],
  },
  lineGraphEditability: {
    persistence: {
      kind: "collection",
      key: "lineGraphEditability",
      idKind: "convex",
    },
    hydration: { phase: "deferred" },
    sync: { isDelta: true, deepFields: ["files", "nodes"] },
    feeds: ["lineActions.editability"],
  },
} satisfies Record<string, ClientSyncRegistryEntry>;
