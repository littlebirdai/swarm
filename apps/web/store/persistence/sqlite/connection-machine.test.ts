import { describe, expect, it } from "bun:test";
import {
  INITIAL_CONNECTION_STATE,
  connectionEpoch,
  connectionHoldsLock,
  connectionKnownWorkerId,
  connectionOwnedWorkerReady,
  isConnectionClosed,
  isConnectionDisabled,
  transitionConnection,
} from "./connection-machine";
import type { CacheEpoch } from "./protocol";
import {
  INITIAL_WORKER_HOST_STATE,
  isWorkerHostClosed,
  isWorkerHostReady,
  isWorkerHostStopping,
  transitionWorkerHost,
  workerHostFailure,
} from "./worker-host-machine";

const EPOCH_1: CacheEpoch = {
  schemaVersion: 1,
  accountEpoch: 1,
  generation: 1,
  principal: "u1",
  updatedAt: 1,
};

const EPOCH_2: CacheEpoch = {
  schemaVersion: 1,
  accountEpoch: 1,
  generation: 2,
  principal: "u1",
  updatedAt: 2,
};

describe("connection state machine", () => {
  it("moves idle -> waiting -> owner -> waiting on lock loss -> closed", () => {
    let s = INITIAL_CONNECTION_STATE;
    expect(connectionEpoch(s)).toBeNull();
    expect(connectionHoldsLock(s)).toBe(false);

    s = transitionConnection(s, { type: "attach", epoch: EPOCH_1 });
    expect(s.kind).toBe("waiting");
    expect(connectionEpoch(s)).toEqual(EPOCH_1);
    expect(connectionHoldsLock(s)).toBe(false);

    s = transitionConnection(s, { type: "lock-granted", epoch: EPOCH_1 });
    expect(s.kind).toBe("waiting");
    expect(connectionHoldsLock(s)).toBe(true);

    s = transitionConnection(s, {
      type: "own-worker-ready",
      epoch: EPOCH_1,
      workerId: "w1",
    });
    expect(s.kind).toBe("owner");
    expect(connectionOwnedWorkerReady(s)).toBe(true);
    expect(connectionKnownWorkerId(s)).toBe("w1");

    s = transitionConnection(s, { type: "lock-lost", epoch: EPOCH_1 });
    expect(s.kind).toBe("waiting");
    expect(connectionHoldsLock(s)).toBe(false);
    expect(connectionKnownWorkerId(s)).toBeNull();

    s = transitionConnection(s, { type: "close" });
    expect(isConnectionClosed(s)).toBe(true);
    s = transitionConnection(s, { type: "attach", epoch: EPOCH_2 });
    expect(isConnectionClosed(s)).toBe(true);
  });

  it("ignores stale-epoch events and tracks peer worker transitions", () => {
    let s = transitionConnection(INITIAL_CONNECTION_STATE, {
      type: "attach",
      epoch: EPOCH_1,
    });
    s = transitionConnection(s, {
      type: "peer-ready",
      epoch: EPOCH_2,
      peerWorkerId: "w-stale",
    });
    expect(s.kind).toBe("waiting");

    s = transitionConnection(s, {
      type: "peer-ready",
      epoch: EPOCH_1,
      peerWorkerId: "w-peer",
    });
    expect(s.kind).toBe("peer");
    expect(connectionKnownWorkerId(s)).toBe("w-peer");

    s = transitionConnection(s, {
      type: "peer-closing",
      peerWorkerId: "w-other",
    });
    expect(s.kind).toBe("peer");

    s = transitionConnection(s, {
      type: "peer-closing",
      peerWorkerId: "w-peer",
    });
    expect(s.kind).toBe("waiting");
    expect(connectionKnownWorkerId(s)).toBeNull();

    s = transitionConnection(s, {
      type: "disable",
      reason: "rotation-limit",
      scope: "account",
    });
    expect(isConnectionDisabled(s)).toBe(true);
    s = transitionConnection(s, { type: "attach", epoch: EPOCH_2 });
    expect(isConnectionDisabled(s)).toBe(true);
  });

  it("guards peer-ready while holding lock and lock-granted while owner", () => {
    let s = transitionConnection(INITIAL_CONNECTION_STATE, {
      type: "attach",
      epoch: EPOCH_1,
    });
    s = transitionConnection(s, { type: "lock-granted", epoch: EPOCH_1 });
    s = transitionConnection(s, {
      type: "peer-ready",
      epoch: EPOCH_1,
      peerWorkerId: "w-peer",
    });
    expect(s.kind).toBe("waiting");
    expect(connectionHoldsLock(s)).toBe(true);

    s = transitionConnection(s, {
      type: "own-worker-ready",
      epoch: EPOCH_1,
      workerId: "w1",
    });
    expect(s.kind).toBe("owner");
    s = transitionConnection(s, { type: "lock-granted", epoch: EPOCH_1 });
    expect(s.kind).toBe("owner");
  });

  it("recovers from per-account rotation-limit disable on purge but keeps permanent disable", () => {
    let s = transitionConnection(INITIAL_CONNECTION_STATE, {
      type: "disable",
      reason: "rotation-limit",
      scope: "account",
    });
    expect(isConnectionDisabled(s)).toBe(true);
    s = transitionConnection(s, { type: "purge" });
    expect(s.kind).toBe("idle");

    let perm = transitionConnection(INITIAL_CONNECTION_STATE, {
      type: "disable",
      reason: "opfs-missing",
      scope: "permanent",
    });
    perm = transitionConnection(perm, { type: "purge" });
    expect(isConnectionDisabled(perm)).toBe(true);
  });
});

describe("worker host state machine", () => {
  it("moves uninitialized -> opening -> ready -> draining -> closed", () => {
    let s = INITIAL_WORKER_HOST_STATE;
    expect(isWorkerHostReady(s)).toBe(false);
    s = transitionWorkerHost(s, { type: "begin-open" });
    expect(s.kind).toBe("opening");
    s = transitionWorkerHost(s, { type: "open-ready" });
    expect(isWorkerHostReady(s)).toBe(true);
    s = transitionWorkerHost(s, { type: "begin-drain" });
    expect(isWorkerHostStopping(s)).toBe(true);
    s = transitionWorkerHost(s, { type: "finish-close" });
    expect(isWorkerHostClosed(s)).toBe(true);
  });

  it("captures failure reason, refuses begin-drain from failed, and never reopens after close", () => {
    let s = transitionWorkerHost(INITIAL_WORKER_HOST_STATE, {
      type: "begin-open",
    });
    s = transitionWorkerHost(s, { type: "fail", reason: "write-failed" });
    expect(workerHostFailure(s)).toBe("write-failed");
    s = transitionWorkerHost(s, { type: "begin-drain" });
    expect(s.kind).toBe("failed");
    expect(workerHostFailure(s)).toBe("write-failed");
    s = transitionWorkerHost(s, { type: "finish-close" });
    expect(isWorkerHostClosed(s)).toBe(true);
    s = transitionWorkerHost(s, { type: "begin-open" });
    expect(isWorkerHostClosed(s)).toBe(true);
  });
});
