import { expect, test } from "bun:test";
import { WEB_COLLECTION_ID_KINDS } from "../../../clientSyncRegistry";
import { isConvexId } from "../../../../lib/entityLinks";
import { installRealm, uninstallRealm } from "../realm";
import { sessionIdFor, SimWorld, tokenFor } from "../world";

test("the ID census accepts rows from real server handlers through the host feeds", async () => {
  installRealm(904);
  try {
    const world = new SimWorld({ seed: 904, rowsPerUser: 0 });
    world.team("census");
    world.user("ada", ["census"]);
    const session = world.session("ada", "session", { agentStatus: "idle" });
    world.task("task", { owner: "ada", session });
    world.doc("doc", { owner: "ada", session });
    await world.start();
    await world.clientAs("ada").mutation("sessionDecisions:ask", {
      api_token: tokenFor("ada"),
      session_id: sessionIdFor(world.idOf(session)),
      question: "Which option?",
      options: [{ label: "First" }, { label: "Second" }],
    });
    const { host } = await world.device("ada");
    await host.refeed();
    await world.settle();
    const state = host.store.getState() as unknown as Record<
      string,
      Record<string, { _id: string }>
    >;
    const checked = new Set<string>();
    for (const [key, kind] of WEB_COLLECTION_ID_KINDS) {
      if (kind !== "convex") continue;
      for (const row of Object.values(state[key] ?? {})) {
        expect(isConvexId(row._id), `${key}:${row._id}`).toBe(true);
        checked.add(key);
      }
    }
    expect([...checked]).toEqual(
      expect.arrayContaining([
        "sessions",
        "conversations",
        "tasks",
        "docs",
        "sessionDecisions",
      ]),
    );
  } finally {
    uninstallRealm();
  }
});
