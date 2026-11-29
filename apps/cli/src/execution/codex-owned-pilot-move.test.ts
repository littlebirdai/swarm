import { expect, test } from "bun:test";
import { bindingFor, fixture, item } from "./codex-owned-pilot-fixture.js";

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

test("a stopped source stays parked when later updates carry higher sequences", async () => {
  const f = fixture();
  try {
    const owned = await claimed(f);
    await f.runtime.processWorkUpdate([
      {
        ...item(f.pilotRequest, owned),
        moveSource: { moveId: "move-1", epoch: owned.epoch },
      },
    ]);
    for (const later of [
      { nextDeliverySequence: 9 },
      { resumeGeneration: 9, nextDeliverySequence: 10 },
    ])
      await f.runtime.processWorkUpdate([
        { ...item(f.pilotRequest, owned), ...later },
      ]);
    expect(f.actions.filter((action) => action === "edge:claim")).toHaveLength(
      1,
    );
    expect(f.moveStops).toHaveLength(1);
  } finally {
    await f.dispose();
  }
});

test("a move for a source with no live pilot neither claims nor wakes it", async () => {
  const f = fixture();
  try {
    const owned = bindingFor(f.pilotRequest, true);
    for (const nextDeliverySequence of [3, 4])
      await f.runtime.processWorkUpdate([
        {
          ...item(f.pilotRequest, owned),
          nextDeliverySequence,
          moveSource: { moveId: "move-1", epoch: owned.epoch },
        },
      ]);
    expect(f.actions).not.toContain("edge:claim");
    expect(f.moveStops).toEqual([]);
  } finally {
    await f.dispose();
  }
});

test("a refused proof leaves the epoch free to run again once the move is gone", async () => {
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
    await f.runtime.processWorkUpdate([
      { ...item(f.pilotRequest, owned), nextDeliverySequence: 9 },
    ]);
    expect(f.actions.filter((action) => action === "edge:claim")).toHaveLength(
      2,
    );
  } finally {
    await f.dispose();
  }
});

test("a move that arrives while the pilot closes still proves the stop", async () => {
  const f = fixture();
  try {
    const owned = await claimed(f);
    const child = f.pilot.children.get(owned.conversationId, owned.epoch);
    const closing = child!.close();
    await f.pilot.stopSourceForMove(owned, "move-1");
    await closing;
    expect(f.moveStops).toHaveLength(1);
    expect(f.actions).not.toContain("edge:release");
  } finally {
    await f.dispose();
  }
});

test("a stop proof that fails in transport is sent again and the lease is not released", async () => {
  const f = fixture();
  try {
    const owned = await claimed(f);
    f.moveStopStatus.push("503");
    await f.runtime.processWorkUpdate([
      {
        ...item(f.pilotRequest, owned),
        moveSource: { moveId: "move-1", epoch: owned.epoch },
      },
    ]);
    expect(f.moveStops).toHaveLength(2);
    expect(f.actions).not.toContain("edge:release");
  } finally {
    await f.dispose();
  }
});

test("a newer move replaces the one a closing pilot had", async () => {
  const f = fixture();
  try {
    const owned = await claimed(f);
    const child = f.pilot.children.get(owned.conversationId, owned.epoch);
    const closing = child!.close();
    const first = f.pilot.stopSourceForMove(owned, "move-old");
    await f.pilot.stopSourceForMove(owned, "move-new");
    await first;
    await closing;
    expect(f.moveStops.map((stop) => stop.move_id)).toEqual(["move-new"]);
  } finally {
    await f.dispose();
  }
});
