import { afterAll, afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { onAuthPrincipalChange } from "../../principalBoundary";
import {
  openOrigin,
  openWindow,
  raceTimeout,
  settle,
  signedInState,
  metaPatches,
  signIn,
  startClient,
  step,
  type TraceOrigin,
} from "./__tests__/trace-harness";

const outboxEntry = (id: string, accountId: string) => ({
  id,
  action: "sendMessage",
  args: ["c1", "hello"],
  ts: 100,
  accountId,
});

async function boot(client: {
  setHydrating(value: boolean): void;
  loadCache(keys?: readonly string[]): Promise<Record<string, any> | null>;
}) {
  client.setHydrating(true);
  const loaded = await client.loadCache(["currentUser", "threadUnread"]);
  client.setHydrating(false);
  return loaded;
}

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

test("a warm spare leaves the active window's cache intact on a sibling account switch", async () => {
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
  await step(origin, spare, "siblingAccountSwitch(userA->userB)", async () => {
    onAuthPrincipalChange({ previous: "userA", next: "userB" });
    await settle(20);
  });
  let loaded: Record<string, any> | null = null;
  await step(origin, active, "read", async () => {
    loaded = await client.loadCache(["currentUser", "threadUnread"]);
  });
  const outbox = await client.loadOutbox();
  expect(loaded).toEqual({
    currentUser: { _id: "userB" },
    threadUnread: { count: 1 },
  });
  expect(outbox.map((entry) => entry.id)).toEqual(["oB"]);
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

test("the principal boundary switches accounts with another IndexedDB connection open", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  await step(origin, w1, "flush+outbox", async () => {
    c1.writePatches(metaPatches(), signedInState("userA", 3));
    await c1.enqueueDispatch(outboxEntry("o1", "userA"));
    await c1.flushPersistence();
  });
  const holder = await new Promise<IDBDatabase>((resolve) => {
    const request = origin!.idb.open("codecast-durable-v1");
    request.onsuccess = () => resolve(request.result);
  });
  holder.onversionchange = () => {};
  let purgeOutcome: unknown = null;
  await step(origin, w1, "reset+purge(blocked)", async () => {
    purgeOutcome = await raceTimeout(
      c1.purgeLocalCache({ keepPendingInputFor: "userA", reason: "reset" }),
      300,
    );
  });
  await step(origin, w1, "signIn(userB)+boundary", async () => {
    signIn(origin!, "userB");
    onAuthPrincipalChange({ previous: "userA", next: "userB" });
    await settle(20);
  });
  holder.close();
  await settle(20);
  expect(purgeOutcome).not.toBe("timeout");
  expect(c1.currentEpoch()?.principal).toBe("userB");
  expect(await c1.loadOutbox()).toEqual([]);
  const trace = {
    triples: origin.triples,
    timeline: origin.timeline,
    purgeOutcome: purgeOutcome === "timeout" ? "timeout" : "complete",
  };
  observed["own-sign-in-mid-purge"] = trace;
  if (!recording)
    expect(trace).toEqual(recorded["own-sign-in-mid-purge"] as typeof trace);
});
