import { afterEach, expect, test } from "bun:test";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { SharedWorkerThreadPool } from "./daemon-pool-worker-host.js";
import {
  closeDaemonWorkers,
  configureDaemonWorkers,
  daemonWorkerHealth,
  daemonWorkersEnabled,
  refreshWorkerRedaction,
  resetDaemonWorkersForTest,
  scanWorkerHost,
  ingestWorkerHost,
} from "./workers/bridge.js";
import { encodeWorkerBody } from "./workers/pool-wire.js";
import { WorkerUnavailable } from "./workers/worker-errors.js";

afterEach(async () => {
  await closeDaemonWorkers();
  resetDaemonWorkersForTest();
});

test("the real thread acknowledges its startup snapshot before it answers work", async () => {
  const secret = "synthetic-worker-token-8c6417f70bab";
  const pool = await SharedWorkerThreadPool.start({
    incarnation: 10,
    poolVersion: 1,
    lastGoodVersion: 1,
    lastGoodSnapshot: encodeWorkerBody([
      { value: secret, name: "TRACE_TOKEN" },
    ]),
  });
  const host = pool.createKindHost("ingest");
  try {
    expect(await host.request("ping", null)).toBe("pong");
    expect(host.state.generation).toBe(1);
    const result = await host.request("prepareBatch", {
      messages: [
        {
          role: "human",
          timestamp: 1,
          content: secret,
          thinking: secret,
          toolCalls: [{ id: "one", name: "test", input: { value: secret } }],
          toolResults: [{ toolUseId: "one", content: secret }],
        },
      ],
    });
    const output = JSON.stringify(result);
    expect(output).toContain("TRACE_TOKEN");
    expect(output).not.toContain(secret);
    await expect(
      host.request("ping", "a".repeat(17 * 1024 * 1024)),
    ).rejects.toThrow("payload_too_large");
    await expect(host.request("ping", { function: () => 1 })).rejects.toThrow(
      "payload_not_cloneable",
    );
    expect(await host.request("ping", null)).toBe("pong");
    expect(host.state.generation).toBe(1);
  } finally {
    await pool.close();
  }
});

test("snapshot failure gates text and a clean refresh restores preparation", async () => {
  await configureDaemonWorkers();
  const host = ingestWorkerHost()!;
  await refreshWorkerRedaction(null);
  expect(daemonWorkerHealth().pool.code).toBe("redaction_snapshot_failed");
  await expect(
    host.request("prepareBatch", { messages: [] }, { timeoutMs: 50 }),
  ).rejects.toThrow("redaction_not_ready");
  expect(await host.request("ping", null)).toBe("pong");
  await refreshWorkerRedaction([]);
  expect(await host.request("prepareBatch", { messages: [] })).toEqual({
    messages: [],
    bytes: [],
  });
  expect(daemonWorkerHealth().pool.status).toBe("ok");
});

test("closing during configure fences late starts and leaves the routing facade installed", async () => {
  const configuring = configureDaemonWorkers();
  const scan = scanWorkerHost();
  const closing = closeDaemonWorkers();
  expect(closeDaemonWorkers()).toBe(closing);
  await expect(configureDaemonWorkers()).rejects.toThrow("closing");
  await Promise.all([configuring, closing]);
  expect(daemonWorkersEnabled()).toBe(true);
  expect(scanWorkerHost()).toBe(scan);
  await expect(scan?.request("ping", null)).rejects.toBeInstanceOf(
    WorkerUnavailable,
  );
  expect(daemonWorkerHealth()).toEqual({
    pool: { status: "ok", code: "", retryAt: 0 },
    probe: { status: "ok", code: "", retryAt: 0 },
  });
});

test("a superseded start settles and scan routing stays stable across replacement", async () => {
  const starting = configureDaemonWorkers();
  const scan = scanWorkerHost();
  await Promise.all([starting, configureDaemonWorkers()]);
  expect(scanWorkerHost()).toBe(scan);
  expect(await scan?.request("ping", null)).toBe("pong");
});

test("a terminated thread releases its generation and a new thread answers queued work", async () => {
  const closed: number[] = [];
  const pool = await SharedWorkerThreadPool.start({
    config: { backoffMs: [1] },
    onGenerationEnded: (_incarnation, generation) => closed.push(generation),
  });
  const scan = pool.createKindHost("scan");
  try {
    expect(await scan.request("ping", null)).toBe("pong");
    const old = scan.state.generation;
    const { exitWorkerThreads } = await import("./daemon-pool-worker-host.js");
    exitWorkerThreads();
    expect(closed).toEqual([old]);
    await pollUntil(async () => {
      try {
        return (
          (await scan.request("ping", null, { timeoutMs: 100 })) === "pong" &&
          scan.state.generation > old
        );
      } catch {
        return false;
      }
    }, "replacement thread responds");
    expect(scan.state.generation).toBeGreaterThan(old);
  } finally {
    await pool.close();
  }
});
