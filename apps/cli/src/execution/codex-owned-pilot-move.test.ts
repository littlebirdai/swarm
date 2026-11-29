import { expect, test } from "bun:test";
import { fixture, item } from "./codex-owned-pilot-fixture.js";

async function claimed(f: ReturnType<typeof fixture>) {
  await f.runtime.processWorkUpdate([item(f.pilotRequest)]);
  const owned = f.ready(f.pilotRequest);
  await f.runtime.processWorkUpdate([item(f.pilotRequest, owned)]);
  expect(f.actions).toContain("edge:claim");
  return owned;
}

test("a move stops the owned runtime and proves the stop with the run lease before any release", async () => {
  const f = fixture();
  try {
    const owned = await claimed(f);
    const moving = {
      ...item(f.pilotRequest, owned),
      moveSource: { moveId: "move-1", epoch: owned.epoch },
    };
    await f.runtime.processWorkUpdate([moving]);
    await f.runtime.processWorkUpdate([moving]);
    expect(f.moveStops).toEqual([
      {
        v: 1,
        session: owned.conversationId,
        run: owned.epoch,
        fencing_token: expect.any(String),
        move_id: "move-1",
        boot: owned.daemonBootId,
        runtime: owned.runtimeId,
      },
    ]);
    expect(f.actions).not.toContain("edge:release");
    expect(f.pilot.getProcessIds()).toEqual([]);
  } finally {
    await f.dispose();
  }
});

test("a refused stop proof still releases the lease, and the stopped source does not claim again", async () => {
  const f = fixture();
  try {
    const owned = await claimed(f);
    f.moveStopStatus.push("stale");
    await f.runtime.processWorkUpdate([
      {
        ...item(f.pilotRequest, owned),
        moveSource: { moveId: "move-1", epoch: owned.epoch },
      },
    ]);
    await f.runtime.processWorkUpdate([item(f.pilotRequest, owned)]);
    const after = f.actions.slice(
      f.actions.indexOf("edge:move.source-stopped"),
    );
    expect(after).toEqual(["edge:move.source-stopped", "edge:release"]);
    expect(f.actions.filter((action) => action === "edge:claim")).toHaveLength(
      1,
    );
  } finally {
    await f.dispose();
  }
});
