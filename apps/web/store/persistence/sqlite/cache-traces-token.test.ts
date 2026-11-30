import { afterAll, afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAuthPrincipalTracker } from "@platform/auth/web";
import { AUTH_JWT_STORAGE_KEY } from "../../__tests__/fixtures/fakeAuthToken";
import { authPrincipal } from "../../../lib/authPrincipal";
import {
  purgeDurableAuthValues,
  subscribeAuthStorageWrites,
  readDurableAuthValue,
} from "../../../lib/durableAuthStorage";
import {
  metaPatches,
  openOrigin,
  openWindow,
  settle,
  signedInState,
  startClient,
  step,
  type TraceOrigin,
} from "./__tests__/trace-harness";

const RECORDED = join(import.meta.dir, "__tests__", "cache-traces-token.json");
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

function record(name: string, extra: Record<string, unknown> = {}) {
  const trace = {
    triples: origin!.triples,
    timeline: origin!.timeline,
    ...extra,
  };
  observed[name] = trace;
  if (!recording) expect(trace).toEqual(recorded[name] as typeof trace);
}

async function boot(client: {
  setHydrating(value: boolean): void;
  loadCache(keys?: readonly string[]): Promise<Record<string, any> | null>;
}) {
  client.setHydrating(true);
  const loaded = await client.loadCache(["currentUser", "threadUnread"]);
  client.setHydrating(false);
  return loaded;
}

test("a fresh tab reads signed-out and adopts the durable token silently; a focus check strands it", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  await step(origin, w1, "flush", async () => {
    c1.writePatches(metaPatches(), signedInState("userA", 2));
    await c1.flushPersistence();
  });
  const token = origin.storage.getItem(AUTH_JWT_STORAGE_KEY) ?? "";
  const seed = origin.idb.open("codecast-auth", 1);
  await new Promise<void>((resolve, reject) => {
    seed.onupgradeneeded = () => seed.result.createObjectStore("tokens");
    seed.onsuccess = () => {
      const tx = seed.result.transaction("tokens", "readwrite");
      tx.objectStore("tokens").put(token, AUTH_JWT_STORAGE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    };
    seed.onerror = () => reject(seed.error);
  });
  origin.active = null;
  origin.storage.removeItem(AUTH_JWT_STORAGE_KEY);
  await settle();
  const w2 = await openWindow(origin);
  const fresh = createAuthPrincipalTracker({
    jwtKey: AUTH_JWT_STORAGE_KEY,
    subscribeWrites: subscribeAuthStorageWrites,
    readDurable: readDurableAuthValue,
    localStorage: origin.storage,
    eventTarget: w2,
  });
  const changes: string[] = [];
  const epochBefore = fresh.epoch();
  fresh.subscribe((change) =>
    changes.push(`${change.previous}->${change.next}`),
  );
  const freshTab = {
    snapshot: fresh.snapshot(),
    current: fresh.current(),
    tokenState: fresh.tokenState(),
  };
  origin.triples.push({
    window: "w2",
    from: "cold",
    event: "boot",
    to: "signedOut",
    writes: [],
  });
  await fresh.resolve();
  const adopted = {
    freshTab,
    bootListener: [...changes],
    bootEpochMoved: fresh.epoch() !== epochBefore,
    currentAfterBoot: fresh.current(),
  };
  origin.triples.push({
    window: "w2",
    from: "signedOut",
    event: "check",
    to: "signedOut",
    writes: [],
  });
  fresh.check();
  record("durable-token-adopt", {
    ...adopted,
    afterCheck: {
      listener: changes,
      current: fresh.current(),
      snapshot: fresh.snapshot(),
    },
  });
  await purgeDurableAuthValues([AUTH_JWT_STORAGE_KEY]);
  seed.result.close();
});
