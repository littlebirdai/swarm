import { removedRowsWindowId } from "../removed-rows";
import { initialScope } from "../scope-sync-state";
import { useMySends } from "../../hooks/useMySends";
import { useSyncProjectOutputs } from "../../hooks/useSyncProjectOutputs";
import { useSecretHistory } from "../../hooks/useSyncSecrets";
import { useThreadsInboxSync } from "../../hooks/useThreadsSync";
import { expect, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { useSyncArtifacts } from "../../hooks/useSyncArtifacts";
import { useSyncDeployTargets } from "../../hooks/useSyncDeployTargets";
import { isConvexId } from "../../lib/entityLinks";
import { mountWeb } from "../../test-helpers/mountWeb";
import { WEB_COLLECTION_ID_KINDS } from "../clientSyncRegistry";

const team = "t".repeat(32);
const deploy = "d".repeat(32);
const project = "p".repeat(32);
const secret = "s".repeat(32);
const root = "r".repeat(32);
const send = "ms:message";

function Feeders() {
  useSyncArtifacts();
  useSyncDeployTargets(team);
  useMySends();
  useSyncProjectOutputs(project);
  useSecretHistory("events", secret, true);
  useThreadsInboxSync();
  return null;
}

test("the persisted ID census matches rows emitted by mounted feeders", async () => {
  const { store } = await mountWeb(<Feeders />, {
    authenticated: true,
    setup(backend) {
      backend.set(makeFunctionReference<"query">("userSends:mine"), {
        rows: [{ _id: send, timestamp: Date.now(), content: "Sent" }],
        nextBefore: null,
      });
      backend.set(makeFunctionReference<"query">("projectOutputs:members"), {
        project: { id: project },
        sessions: [],
        tasks: [],
        plan_ids: [],
      });
      backend.set(makeFunctionReference<"query">("projectOutputs:items"), {
        project_id: project,
        docs: [],
        pages: [],
        prs: [],
      });
      backend.set(makeFunctionReference<"query">("secrets:events"), []);
      backend.set(makeFunctionReference<"query">("threads:listMine"), {
        entries: [],
        payload: { chat: { threads: [{ root_id: root, channel_id: team }] } },
      });

      backend.set(makeFunctionReference<"query">("artifacts:listForWeb"), {
        artifacts: [
          { slug: "roadmap-release", title: "Release", updated_at: 1 },
        ],
      });
      backend.set(makeFunctionReference<"query">("deployTargets:view"), {
        team_id: team,
        targets: [
          {
            repository: "example/web",
            name: "prod",
            live: { _id: deploy, status: "live", short_id: "d1" },
          },
        ],
      });
      backend.set(
        makeFunctionReference<"query">("deployRefs:recentForTeam"),
        [],
      );
    },
  });

  const state = store.getState() as unknown as Record<
    string,
    Record<string, { _id: string }>
  >;
  for (const [collection, idKind] of WEB_COLLECTION_ID_KINDS) {
    for (const [key, row] of Object.entries(state[collection] ?? {})) {
      expect(row._id, `row key for ${collection}`).toBe(key);
      if (idKind === "convex")
        expect(isConvexId(key), `${collection}:${key}`).toBe(true);
    }
  }
  const expected = [
    ["artifacts", "roadmap-release", "synthetic"],
    ["deployTargets", "example/web#prod", "synthetic"],
    ["teamDeploys", deploy, "convex"],
    ["mySends", send, "synthetic"],
    ["projectOutputs", `${project}:items`, "synthetic"],
    ["secretHistory", `events:${secret}`, "synthetic"],
    ["chatThreadSummaries", root, "convex"],
  ] as const;
  for (const [collection, id, kind] of expected) {
    expect(state[collection]?.[id]?._id, `${collection}:${id}`).toBe(id);
    expect(WEB_COLLECTION_ID_KINDS.get(collection)).toBe(kind);
    expect(isConvexId(id)).toBe(kind === "convex");
  }
  expect(state.projectOutputs?.[project]?._id).toBe(project);
  const task = "t".repeat(32);
  const scope = "project:" + project;
  const storeState = store.getState();
  storeState.syncTable("tasks", [
    { _id: task, short_id: "ct-1", home_scope: scope },
  ]);
  store.setState({
    scopeViewTargets: { census: [{ kind: "task", id: task }] },
  });
  const rows = [{ collection: "tasks" as const, id: task, row: null }];
  store.getState().applyScopeReplay({
    scope,
    next: initialScope,
    disk: { scope, mode: "delta", rows },
    changes: { rows, deferrals: {} },
  });
  const removed = removedRowsWindowId() + ":tasks:" + task;
  expect(store.getState().removedRows[removed]?._id).toBe(removed);
  expect(WEB_COLLECTION_ID_KINDS.get("removedRows")).toBe("synthetic");
});
