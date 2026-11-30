import { afterEach, expect, test } from "bun:test";
import { SharedWorkerThreadPool } from "./daemon-pool-worker-host.js";
import { setKnownValuesForTest } from "./known-value-redaction.js";
import { redactSecrets } from "./redact.js";
import {
  closeDaemonWorkers,
  configureDaemonWorkers,
  daemonWorkersEnabled,
  scanWorkerHost,
} from "./workers/bridge.js";
import { WorkerUnavailable } from "./workers/host.js";

const KNOWN_SECRET = "trace-known-value-7Qm2Vx9Lr4Kp8Zt1Wn6Yb3Hc";

const pools: SharedWorkerThreadPool[] = [];

async function startPool() {
  const pool = await SharedWorkerThreadPool.start();
  pools.push(pool);
  return pool;
}

afterEach(() => {
  setKnownValuesForTest(null);
  for (const pool of pools.splice(0)) pool.close();
  closeDaemonWorkers();
});

test("observed: a real worker thread answers ping on generation 1", async () => {
  const pool = await startPool();
  const host = pool.createKindHost("scan");
  expect(host.state.generation).toBe(0);
  expect(await host.request("ping", null, { timeoutMs: 10_000 })).toBe("pong");
  expect(host.state.generation).toBe(1);
  expect(host.state.pid).toBe(process.pid);
});

test("observed: known-value redaction is a no-op inside the worker thread", async () => {
  setKnownValuesForTest([{ value: KNOWN_SECRET, name: "TRACE_TOKEN" }]);
  expect(redactSecrets(`token ${KNOWN_SECRET}`)).not.toContain(KNOWN_SECRET);
  const pool = await startPool();
  const host = pool.createKindHost("ingest");
  const prepared = (await host.request(
    "prepareBatch",
    {
      messages: [
        { role: "user", content: `token ${KNOWN_SECRET}`, timestamp: 1 },
      ],
      origin: "service",
    },
    { timeoutMs: 30_000 },
  )) as { messages: Array<{ content: string }> };
  expect(prepared.messages[0]?.content).toContain(KNOWN_SECRET);
});

test("observed: a payload over 16 MiB crosses the thread with no byte cap", async () => {
  const pool = await startPool();
  const host = pool.createKindHost("ingest");
  const content = "a".repeat(17 * 1024 * 1024);
  const prepared = (await host.request(
    "prepareBatch",
    { messages: [{ role: "user", content, timestamp: 1 }], origin: "service" },
    { timeoutMs: 60_000 },
  )) as { messages: Array<{ content: string }>; bytes: number[] };
  expect(prepared.bytes[0]).toBeGreaterThan(100_000);
  expect(prepared.messages).toHaveLength(1);
});

test("observed: a DataCloneError on send tears down the worker as a crash", async () => {
  const pool = await startPool();
  const host = pool.createKindHost("scan");
  expect(await host.request("ping", null, { timeoutMs: 10_000 })).toBe("pong");
  const unclonable = await host
    .request("ping", { fn: () => 1 }, { timeoutMs: 10_000 })
    .then(
      () => null,
      (error: unknown) => error,
    );
  expect(unclonable).toBeInstanceOf(WorkerUnavailable);
  const during = await host.request("ping", null, { timeoutMs: 10_000 }).then(
    () => null,
    (error: unknown) => error,
  );
  expect(during).toBeInstanceOf(WorkerUnavailable);
});

test("observed: a close during configureDaemonWorkers is undone when it resumes", async () => {
  const configuring = configureDaemonWorkers();
  closeDaemonWorkers();
  expect(daemonWorkersEnabled()).toBe(false);
  await configuring;
  expect(daemonWorkersEnabled()).toBe(true);
  expect(scanWorkerHost()).not.toBeNull();
});
