import { expect, test } from "bun:test";
import type { CacheEpoch, WorkerHandle } from "./protocol";
import { createRpcChannelManager } from "./rpc-channel";

const epoch = (generation: number): CacheEpoch => ({
  schemaVersion: 116,
  accountEpoch: 1,
  copyLineage: 1,
  generation,
  principal: "userA",
  updatedAt: generation,
});

function manager(timeoutMs = 20) {
  const state = {
    closed: false,
    disabled: false,
    activeEpoch: epoch(1) as CacheEpoch | null,
    ownedWorker: { postMessage() {}, terminate() {} } as WorkerHandle | null,
    ownedWorkerId: "w-1" as string | null,
    ownedWorkerReady: true,
    knownWorkerId: "w-1" as string | null,
    sharedChannel: null,
  };
  const timeouts: CacheEpoch[] = [];
  const lost: string[] = [];
  const rpc = createRpcChannelManager({
    clientId: "client",
    channelTransport: null,
    workerTimeoutMs: timeoutMs,
    now: () => Date.now(),
    getState: () => state,
    clearKnownWorker: () => {
      state.knownWorkerId = null;
    },
    onTimeout: (timedOut) => timeouts.push(timedOut),
    onWriteLost: (_epoch, reason) => lost.push(reason),
  });
  return { rpc, state, timeouts, lost };
}

test("a timeout of a request for an epoch that is no longer active rotates nothing", async () => {
  const { rpc, state, timeouts } = manager();
  const request = rpc.enqueueAndDispatch({
    epoch: epoch(1),
    principal: "userA",
    op: "ping",
    payload: {},
    reqId: "r1",
    deadline: Date.now() + 20,
  });
  state.activeEpoch = epoch(2);

  await expect(request).rejects.toThrow("timed out");
  expect(timeouts).toEqual([]);
});

test("a timeout of a request for the active epoch rotates it", async () => {
  const { rpc, timeouts } = manager();
  const request = rpc.enqueueAndDispatch({
    epoch: epoch(1),
    principal: "userA",
    op: "ping",
    payload: {},
    reqId: "r1",
    deadline: Date.now() + 20,
  });

  await expect(request).rejects.toThrow("timed out");
  expect(timeouts.map((timedOut) => timedOut.generation)).toEqual([1]);
});

test("a write lost to a replaced worker is reported before its promise settles", async () => {
  const { rpc, lost } = manager(5000);
  const write = rpc.enqueueAndDispatch({
    epoch: epoch(1),
    principal: "userA",
    op: "flushBatch",
    payload: {},
    reqId: "w1",
    deadline: Date.now() + 5000,
  });
  const settled = write.catch(() => "rejected");
  rpc.redispatchForWorkerChange("v116-a1-g1", "w-2");

  expect(lost).toEqual(["Worker replaced during write"]);
  expect(await settled).toBe("rejected");
});

test("synchronous postMessage failure on a write calls onWriteLost synchronously", async () => {
  const lost: string[] = [];
  const rpc = createRpcChannelManager({
    clientId: "c1",
    channelTransport: null,
    workerTimeoutMs: 50,
    now: () => 0,
    getState: () => ({
      closed: false,
      disabled: false,
      activeEpoch: epoch(1),
      ownedWorker: {
        postMessage: () => {
          throw new Error("worker dead");
        },
        terminate: () => {},
      },
      ownedWorkerId: "w1",
      ownedWorkerReady: true,
      knownWorkerId: "w1",
      sharedChannel: null,
    }),
    clearKnownWorker: () => {},
    onTimeout: () => {},
    onWriteLost: (_epoch, reason) => lost.push(reason),
  });

  const write = rpc.enqueueAndDispatch({
    epoch: epoch(1),
    principal: "userA",
    op: "flushBatch",
    payload: {},
    reqId: "req-sync-fail",
    deadline: 50,
  });
  expect(lost).toEqual(["Error: worker dead"]);
  await expect(write).rejects.toThrow("Error: worker dead");
});

test("write dispatched when target vanishes after waitForReadyOrTimeout calls onWriteLost synchronously", async () => {
  const lost: string[] = [];
  let ready = false;
  const rpc = createRpcChannelManager({
    clientId: "c1",
    channelTransport: null,
    workerTimeoutMs: 50,
    now: () => 0,
    getState: () => ({
      closed: false,
      disabled: false,
      activeEpoch: epoch(1),
      ownedWorker: ready
        ? { postMessage: () => {}, terminate: () => {} }
        : null,
      ownedWorkerId: ready ? "w1" : null,
      ownedWorkerReady: ready,
      knownWorkerId: ready ? "w1" : null,
      sharedChannel: null,
    }),
    clearKnownWorker: () => {},
    onTimeout: () => {},
    onWriteLost: (_epoch, reason) => lost.push(reason),
  });

  const waiting = rpc.waitForReadyOrTimeout("v116-a1-g1", 50);
  ready = true;
  rpc.notifyReadyWaiters();
  ready = false;
  expect(await waiting).toBe("ready");

  const write = rpc.enqueueAndDispatch({
    epoch: epoch(1),
    principal: "userA",
    op: "flushBatch",
    payload: {},
    reqId: "req-no-target",
    deadline: 50,
  });
  expect(lost).toEqual(["No worker target available"]);
  await expect(write).rejects.toThrow("No worker target available");
});
