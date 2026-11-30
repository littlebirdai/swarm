import { afterAll, afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  openOrigin,
  openWindow,
  settle,
  signedInState,
  metaPatches,
  signIn,
  startClient,
  step,
  type TraceOrigin,
} from "./__tests__/trace-harness";

const RECORDED = join(
  import.meta.dir,
  "__tests__",
  "cache-traces-boundary.json",
);
const recording = process.env.TRACE_RECORD === "1";
const recorded: Record<string, unknown> = recording
  ? {}
  : JSON.parse(readFileSync(RECORDED, "utf8"));
const observed: Record<string, unknown> = {};

let origin: TraceOrigin | null = null;

afterEach(async () => {
  await origin?.restore();
  origin = null;
});

afterAll(() => {
  if (recording)
    writeFileSync(RECORDED, `${JSON.stringify(observed, null, 2)}\n`);
});

test("a warm spare purges on a sibling's account switch and tears down the active window's epoch", async () => {
  origin = await openOrigin();
  const active = await openWindow(origin);
  const client = await startClient(origin, active);
  await step(origin, active, "boot", async () => {
    client.setHydrating(true);
    await client.loadCache(["currentUser", "threadUnread"]);
    client.setHydrating(false);
  });
  await step(origin, active, "signIn(userB)+boot", async () => {
    signIn(origin!, "userB");
    await client.loadCache(["currentUser"]);
    client.writePatches(metaPatches(), signedInState("userB", 1));
    await client.enqueueDispatch({
      id: "oB",
      action: "sendMessage",
      args: ["c1", "hi"],
      ts: 1,
      accountId: "userB",
    });
    await client.flushPersistence();
  });
  const spare = await openWindow(origin, { warmSpare: true });
  const { onAuthPrincipalChange } = await import("../../principalBoundary");
  await step(origin, spare, "siblingAccountSwitch(userA->userB)", async () => {
    onAuthPrincipalChange({ previous: "userA", next: "userB" });
    await settle(20);
  });
  let loaded: Record<string, any> | null = null;
  await step(origin, active, "read", async () => {
    loaded = await client.loadCache(["currentUser", "threadUnread"]);
  });
  const outbox = await client.loadOutbox();
  const trace = {
    triples: origin.triples,
    timeline: origin.timeline,
    loaded,
    outbox: outbox.map((entry) => entry.id),
  };
  observed["warm-spare-purge"] = trace;
  if (!recording)
    expect(trace).toEqual(recorded["warm-spare-purge"] as typeof trace);
});
