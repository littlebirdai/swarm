import { describe, expect, setSystemTime, test } from "bun:test";
import {
  edgePromptFixture,
  installEdgePromptTestClock,
} from "../test-helpers/edge-prompt.testkit";
import {
  boot,
  leaseMs,
  machine,
  start,
} from "../test-helpers/run-lease.testkit";

installEdgePromptTestClock();

describe("fenced answer delivery", () => {
  test("an answer queued before the lease lapses is finished and dropped by the next fetch", async () => {
    const f = await edgePromptFixture("permission");
    await f.answer({ type: "allow" });
    setSystemTime(new Date(start + leaseMs + 1));
    expect(await f.next()).toEqual({ v: 1, status: "empty" });
    const [row] = await f.rows();
    expect(row?.finished_at).toBeNumber();
  });

  const queueBeforeProjection = async () => {
    const f = await edgePromptFixture("permission");
    const [lease] = await f.t.run(({ db }) => db.query("run_leases").collect());
    await f.t.run(({ db }) =>
      db.insert("edge_prompt_answers", {
        conversation_id: f.conversation,
        owner_user_id: f.owner,
        actor_user_id: String(f.owner),
        device_id: machine,
        boot,
        run: 1,
        lease_id: lease!._id,
        turn_id: f.target.turn_id,
        prompt_id: "not-yet-projected",
        request_key: "not-yet-projected",
        prompt_digest: `sha256:${"0".repeat(64)}`,
        answer: { type: "allow" },
      }),
    );
    expect(await f.next()).toEqual({ v: 1, status: "empty" });
    return f;
  };

  test("V6: an answer for a prompt not yet projected stays pending while its lease and boot are live", async () => {
    const f = await queueBeforeProjection();
    const row = (await f.rows()).find(
      (r) => r.prompt_id === "not-yet-projected",
    );
    expect(row?.finished_at).toBeUndefined();
  });
});
