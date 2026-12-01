import { expect, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { useSyncArtifacts } from "../../hooks/useSyncArtifacts";
import { useSyncDeployTargets } from "../../hooks/useSyncDeployTargets";
import { isConvexId } from "../../lib/entityLinks";
import { mountWeb } from "../../test-helpers/mountWeb";
import {
  WEB_COLLECTION_ID_KINDS,
  WEB_COLLECTION_INDEXES,
} from "../clientSyncRegistry";

const team = "t".repeat(32);
const deploy = "d".repeat(32);

function Feeders() {
  useSyncArtifacts();
  useSyncDeployTargets(team);
  return null;
}

test("the persisted ID census matches rows emitted by the artifact and deploy feeders", async () => {
  const { store } = await mountWeb(<Feeders />, {
    authenticated: true,
    setup(backend) {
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

  expect([...WEB_COLLECTION_ID_KINDS.keys()].sort()).toEqual(
    Object.keys(WEB_COLLECTION_INDEXES).sort(),
  );
  const state = store.getState() as unknown as Record<
    string,
    Record<string, { _id: string }>
  >;
  const observed = new Map<string, string>();
  for (const [collection, idKind] of WEB_COLLECTION_ID_KINDS) {
    const rows = Object.entries(state[collection] ?? {});
    if (!rows.length) continue;
    for (const [key, row] of rows) {
      expect(row._id, `row key for ${collection}`).toBe(key);
      expect(
        isConvexId(key) ? "convex" : "synthetic",
        `id kind for ${collection}:${key}`,
      ).toBe(idKind);
    }
    observed.set(collection, rows[0]![0]);
  }
  expect([...observed.entries()]).toEqual(
    expect.arrayContaining([
      ["artifacts", "roadmap-release"],
      ["deployTargets", "example/web#prod"],
      ["teamDeploys", deploy],
    ]),
  );
});
