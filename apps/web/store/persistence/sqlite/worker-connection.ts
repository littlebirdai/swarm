import type { AuthPrincipalTracker } from "@platform/auth/web";
import { recordCacheEvent } from "../../cache-events";
import {
  addressedChannelName,
  compareEpochOrder,
  epochChannelName,
  epochId,
  epochLockName,
  nextGenerationEpoch,
  resolveTargetEpoch,
  sameEpoch,
  type CacheEpoch,
  type ChannelEndpoint,
  type ChannelTransport,
  type EpochStore,
  type LockAdapter,
  type SqliteWorkerAnnouncement,
  type SqliteWorkerOp,
  type SqliteWorkerPayloads,
  type SqliteWorkerResponse,
  type SqliteWorkerResults,
  type WorkerHandle,
  type WorkerSpawner,
} from "./protocol";
import { createRpcChannelManager, WorkerRpcError } from "./rpc-channel";
import { accountKeyOf } from "./hydrated-epoch";
import { createTransitionGate } from "./transition-gate";
import { createWorkerDrains } from "./worker-drain";
import {
  INITIAL_CONNECTION_STATE,
  connectionEpoch,
  connectionHoldsLock,
  connectionKnownWorkerId,
  connectionOwnedWorkerReady,
  isConnectionClosed,
  isConnectionDisabled,
  isConnectionPermanentlyDisabled,
  transitionConnection,
  type ConnectionEvent,
  type ConnectionState,
  type DisableScope,
} from "./connection-machine";

export { WorkerRpcError };

export type WorkerConnectionDeps = {
  clientId: string;
  auth: Pick<AuthPrincipalTracker, "current" | "tokenState">;
  schemaVersion: number;
  epochStore: EpochStore;
  locks: LockAdapter | null;
  channelTransport: ChannelTransport | null;
  spawnWorker: WorkerSpawner;
  workerTimeoutMs: number;
  drainTimeoutMs?: number;
  now: () => number;
  createId: () => string;
  onOpfsMissing: (reason: string) => void;
  onSqliteRecovered?: () => void;
  onEpochChange?: (epoch: CacheEpoch | null) => void;
  onBeforeClose?: (epoch: CacheEpoch) => void;
};

export type WorkerConnection = {
  ensureActiveEpoch(
    principal: string | null,
    createIfMissing: boolean,
  ): CacheEpoch | null;
  send<K extends SqliteWorkerOp>(
    epoch: CacheEpoch,
    principal: string | null,
    op: K,
    payload: SqliteWorkerPayloads[K],
  ): Promise<SqliteWorkerResults[K]>;
  handleEpochFailure(failedEpoch: CacheEpoch, reason: string): void;
  rotateForPurge(keepPrincipal: string | null): void;
  close(): void;
  currentEpoch(): CacheEpoch | null;
  activeEpoch(): CacheEpoch | null;
  holdsLock(): boolean;
};

const GRACEFUL_CLOSE_TIMEOUT_MS = 150;
const MAX_UNHEALTHY_ROTATIONS = 3;

export function createWorkerConnection(
  deps: WorkerConnectionDeps,
): WorkerConnection {
  const {
    clientId,
    auth,
    schemaVersion,
    epochStore,
    locks,
    channelTransport,
    spawnWorker,
    workerTimeoutMs,
    now,
    createId,
    onOpfsMissing,
    onSqliteRecovered,
    onEpochChange,
    onBeforeClose,
    drainTimeoutMs = GRACEFUL_CLOSE_TIMEOUT_MS,
  } = deps;

  let state: ConnectionState = INITIAL_CONNECTION_STATE;
  const dispatch = (event: ConnectionEvent) => {
    state = transitionConnection(state, event);
  };
  let lockAbort: AbortController | null = null;
  let releaseLock: (() => void) | null = null;
  let activeLockToken: object | null = null;

  let ownedWorker: WorkerHandle | null = null;
  let ownedWorkerId: string | null = null;
  let sharedChannel: ChannelEndpoint | null = null;
  let ownChannel: ChannelEndpoint | null = null;
  let unhealthyRotations = 0;
  let countedAccountKey: string | null = null;
  const transitions = createTransitionGate();

  const rpc = createRpcChannelManager({
    clientId,
    channelTransport,
    workerTimeoutMs,
    now,
    getState: () => ({
      closed: isConnectionClosed(state),
      disabled: isConnectionDisabled(state),
      activeEpoch: connectionEpoch(state),
      ownedWorker,
      ownedWorkerId,
      ownedWorkerReady: connectionOwnedWorkerReady(state),
      knownWorkerId: connectionKnownWorkerId(state),
      sharedChannel,
    }),
    clearKnownWorker: () => {
      dispatch({ type: "clear-peer" });
    },
    onTimeout: (epoch, reason) => rotateToNextGeneration(epoch, reason),
    onWriteLost: (epoch, reason) => rotateToNextGeneration(epoch, reason),
  });

  const drains = createWorkerDrains({
    timeoutMs: drainTimeoutMs,
    onDrained: (drain) => {
      rpc.rejectEpoch(drain.epochId, "Epoch changed");
      rpc.notifyReadyWaiters();
    },
  });

  const disableSqlite = (reason: string, scope: DisableScope = "permanent") => {
    if (isConnectionClosed(state)) return;
    if (isConnectionPermanentlyDisabled(state)) return;
    if (isConnectionDisabled(state) && scope !== "permanent") return;
    dispatch({ type: "disable", reason, scope });
    if (scope === "permanent") unsubscribeEpochStore?.();
    transitions.run(
      () => {
        if (isConnectionClosed(state)) return;
        teardownEpoch(false);
        onOpfsMissing(reason);
        onEpochChange?.(null);
      },
      { essential: true },
    );
  };

  const writeEpochOrDisable = (epoch: CacheEpoch): boolean => {
    try {
      const wrote = epochStore.write(epoch);
      if (wrote === false) {
        disableSqlite("epoch-store-write-failed");
        return false;
      }
      return true;
    } catch {
      disableSqlite("epoch-store-write-failed");
      return false;
    }
  };

  const clearKnownWorkerIfMatches = (deadId: string | null) => {
    if (!deadId) return;
    dispatch({ type: "peer-closing", peerWorkerId: deadId });
    rpc.closeWorkerOutbox(deadId);
  };

  const terminateOwnedWorker = () => {
    const worker = ownedWorker;
    const prevWorkerId = ownedWorkerId;
    ownedWorker = null;
    ownedWorkerId = null;
    clearKnownWorkerIfMatches(prevWorkerId);
    if (worker) {
      try {
        worker.terminate();
      } catch {}
    }
  };

  const closeClientChannels = () => {
    dispatch({ type: "clear-peer" });
    rpc.closeWorkerOutbox();
    try {
      sharedChannel?.close();
    } catch {}
    sharedChannel = null;
    try {
      ownChannel?.close();
    } catch {}
    ownChannel = null;
  };

  const drainOwnedWorker = (epoch: CacheEpoch): boolean => {
    if (!ownedWorker || !connectionOwnedWorkerReady(state) || !ownedWorkerId)
      return false;
    const started = drains.start({
      epochId: epochId(epoch),
      workerId: ownedWorkerId,
      worker: ownedWorker,
      releaseLock,
    });
    if (!started) return false;
    ownedWorker = null;
    ownedWorkerId = null;
    releaseLock = null;
    lockAbort = null;
    activeLockToken = null;
    closeClientChannels();
    rpc.notifyReadyWaiters();
    return true;
  };

  const finishTeardownLocksAndChannels = () => {
    terminateOwnedWorker();
    closeClientChannels();
    lockAbort?.abort();
    lockAbort = null;
    const release = releaseLock;
    releaseLock = null;
    activeLockToken = null;
    release?.();
    rpc.rejectAll("Epoch changed");
    rpc.notifyReadyWaiters();
  };

  const teardownEpoch = (graceful: boolean, closing = false) => {
    const epoch = connectionEpoch(state);
    if (closing && epoch) onBeforeClose?.(epoch);
    const drained = graceful && epoch ? drainOwnedWorker(epoch) : false;
    if (closing) dispatch({ type: "close" });
    else dispatch({ type: "detach" });
    if (drained) return;
    finishTeardownLocksAndChannels();
  };

  const advanceEpochIfMatches = (
    expected: CacheEpoch,
    next: CacheEpoch,
  ): CacheEpoch | null => {
    const stored = epochStore.read();
    if (
      stored &&
      stored.schemaVersion === expected.schemaVersion &&
      stored.accountEpoch === expected.accountEpoch &&
      stored.generation === expected.generation &&
      stored.principal === expected.principal &&
      !stored.failed
    ) {
      if (!writeEpochOrDisable(next)) return null;
      return next;
    }
    if (stored) return stored;
    if (!writeEpochOrDisable(next)) return null;
    return next;
  };

  function rotateToNextGeneration(expected: CacheEpoch, reason: string) {
    transitions.run(() => rotateNow(expected, reason));
  }

  function rotateNow(expected: CacheEpoch, reason: string) {
    if (isConnectionClosed(state) || isConnectionDisabled(state)) return;
    const current = connectionEpoch(state);
    if (!current || !sameEpoch(current, expected)) return;
    const accountKey = accountKeyOf(expected);
    if (accountKey !== countedAccountKey) {
      countedAccountKey = accountKey;
      unhealthyRotations = 0;
    }
    unhealthyRotations++;
    if (unhealthyRotations > MAX_UNHEALTHY_ROTATIONS) {
      disableSqlite("rotation-limit", "account");
      return;
    }
    teardownEpoch(false);
    const next = nextGenerationEpoch(expected, reason, now());
    const target = advanceEpochIfMatches(expected, next);
    if (
      target &&
      !isConnectionClosed(state) &&
      !isConnectionDisabled(state) &&
      target.schemaVersion === schemaVersion &&
      target.principal !== null &&
      target.principal === auth.current() &&
      !target.failed
    ) {
      attachToEpoch(target);
    }
    if (!connectionEpoch(state) && !isConnectionDisabled(state)) {
      onEpochChange?.(null);
    }
  }

  const handleEpochFailure = (failedEpoch: CacheEpoch, reason: string) => {
    if (isConnectionDisabled(state) || isConnectionClosed(state)) return;
    recordCacheEvent("write-failed", {
      engine: "sqlite-worker",
      reason,
      epoch: epochId(failedEpoch),
    });
    rotateToNextGeneration(failedEpoch, reason);
  };

  const handleIncomingMessage = (
    data: unknown,
    source: "owner" | "channel",
  ) => {
    if (!data || typeof data !== "object") return;
    const msg = data as SqliteWorkerResponse | SqliteWorkerAnnouncement;
    if (msg.type === "response") {
      const current = connectionEpoch(state);
      if (msg.ok && current && msg.epochId === epochId(current))
        unhealthyRotations = 0;
      rpc.handleResponse(msg);
      return;
    }
    if (
      source === "owner" &&
      msg.type === "worker-closing" &&
      typeof msg.workerId === "string" &&
      drains.finish(msg.workerId)
    )
      return;
    if (isConnectionClosed(state)) return;
    const current = connectionEpoch(state);
    if (!current || msg.epochId !== epochId(current)) return;
    if (typeof msg.workerId !== "string") return;

    if (msg.type === "worker-ready") {
      if (!msg.epoch || msg.epoch.principal !== current.principal) return;
      if (source === "owner") {
        if (ownedWorker && (!ownedWorkerId || ownedWorkerId === msg.workerId)) {
          ownedWorkerId = msg.workerId;
          dispatch({
            type: "own-worker-ready",
            epoch: current,
            workerId: msg.workerId,
          });
        }
      } else if (!ownedWorker) {
        if (connectionKnownWorkerId(state) !== msg.workerId)
          rpc.closeWorkerOutbox();
        dispatch({
          type: "peer-ready",
          epoch: current,
          peerWorkerId: msg.workerId,
        });
      }
      rpc.notifyReadyWaiters();
      rpc.redispatchForWorkerChange(msg.epochId, rpc.currentTargetWorkerId());
      return;
    }
    if (msg.type === "worker-closing") {
      if (ownedWorkerId === msg.workerId) {
        if (source === "owner")
          handleEpochFailure(current, "owner-worker-closed");
        return;
      }
      if (ownedWorker || connectionKnownWorkerId(state) !== msg.workerId)
        return;
      clearKnownWorkerIfMatches(msg.workerId);
      rpc.redispatchForWorkerChange(msg.epochId, null);
      rpc.sendDiscover(msg.epochId);
      return;
    }
    if (msg.type === "worker-opfs-missing") {
      disableSqlite(String(msg.error ?? "opfs-missing"));
      return;
    }
    if (msg.type === "worker-epoch-failed") {
      if (!msg.epoch || msg.epoch.principal !== current.principal) return;
      handleEpochFailure(msg.epoch, String(msg.reason ?? "write-failed"));
    }
  };

  const requestLock = (epoch: CacheEpoch) => {
    const active = connectionEpoch(state);
    if (
      isConnectionClosed(state) ||
      isConnectionDisabled(state) ||
      !locks ||
      !active ||
      !sameEpoch(active, epoch)
    )
      return;
    const id = epochId(epoch);
    const controller = new AbortController();
    lockAbort = controller;
    let lockOwnedByCall = false;
    const lockToken = {};
    void locks
      .request(epochLockName(epoch), controller.signal, () => {
        const current = connectionEpoch(state);
        if (
          isConnectionClosed(state) ||
          isConnectionDisabled(state) ||
          controller.signal.aborted ||
          !current ||
          epochId(current) !== id
        )
          return;
        let heldResolved = false;
        let resolveHeld!: () => void;
        const held = new Promise<void>((resolve) => {
          resolveHeld = () => {
            if (heldResolved) return;
            heldResolved = true;
            resolve();
          };
          releaseLock = resolveHeld;
        });
        lockOwnedByCall = true;
        activeLockToken = lockToken;
        dispatch({ type: "lock-granted", epoch });
        rpc.closeWorkerOutbox();
        rpc.redispatchForWorkerChange(id, null);
        const afterDispatch = connectionEpoch(state);
        if (
          isConnectionClosed(state) ||
          isConnectionDisabled(state) ||
          activeLockToken !== lockToken ||
          !afterDispatch ||
          epochId(afterDispatch) !== id
        ) {
          resolveHeld();
          return;
        }
        try {
          const worker = spawnWorker(
            epoch,
            (data) => handleIncomingMessage(data, "owner"),
            (message) => {
              const cur = connectionEpoch(state);
              if (!cur || epochId(cur) !== id) return;
              handleEpochFailure(epoch, message);
            },
          );
          ownedWorker = worker;
          worker.postMessage({ type: "init", epoch });
        } catch (error) {
          terminateOwnedWorker();
          if (activeLockToken === lockToken) {
            releaseLock?.();
            releaseLock = null;
            dispatch({ type: "lock-lost", epoch });
            activeLockToken = null;
          }
          handleEpochFailure(epoch, String(error));
          return;
        }
        return held;
      })
      .catch(() => {})
      .finally(() => {
        if (lockAbort === controller) lockAbort = null;
        if (lockOwnedByCall && activeLockToken === lockToken) {
          releaseLock = null;
          activeLockToken = null;
          dispatch({ type: "lock-lost", epoch });
          terminateOwnedWorker();
          rpc.closeWorkerOutbox();
          rpc.rejectWritesForEpoch(id, "Lock lost");
          const current = connectionEpoch(state);
          if (
            !isConnectionClosed(state) &&
            !isConnectionDisabled(state) &&
            current &&
            epochId(current) === id
          ) {
            rpc.redispatchForWorkerChange(id, null);
            rpc.sendDiscover(id);
            queueMicrotask(() => {
              const cur = connectionEpoch(state);
              if (
                !isConnectionClosed(state) &&
                !isConnectionDisabled(state) &&
                cur &&
                epochId(cur) === id &&
                !connectionHoldsLock(state) &&
                !lockAbort
              ) {
                requestLock(cur);
              }
            });
          }
        }
      });
  };

  function attachToEpoch(epoch: CacheEpoch) {
    if (
      isConnectionClosed(state) ||
      isConnectionDisabled(state) ||
      epoch.principal === null
    )
      return;
    const prevEpoch = connectionEpoch(state);
    if (prevEpoch && sameEpoch(prevEpoch, epoch)) return;
    teardownEpoch(
      Boolean(prevEpoch && prevEpoch.principal === epoch.principal),
    );
    dispatch({ type: "attach", epoch });
    onEpochChange?.(epoch);
    if (!channelTransport || !locks) return;

    const baseChannel = epochChannelName(epoch);
    sharedChannel = channelTransport.open(baseChannel, (data) =>
      handleIncomingMessage(data, "channel"),
    );
    ownChannel = channelTransport.open(
      addressedChannelName(baseChannel, clientId),
      (data) => handleIncomingMessage(data, "channel"),
    );

    requestLock(epoch);
  }

  const followStoredEpoch = (next: CacheEpoch | null) => {
    const current = connectionEpoch(state);
    if (isConnectionClosed(state) || isConnectionDisabled(state) || !current)
      return;
    if (next && compareEpochOrder(next, current) < 0) return;
    if (next && sameEpoch(next, current)) return;
    if (
      next &&
      next.schemaVersion === schemaVersion &&
      next.principal !== null &&
      next.principal === auth.current() &&
      !next.failed
    ) {
      attachToEpoch(next);
      return;
    }
    teardownEpoch(false);
    onEpochChange?.(null);
  };

  const unsubscribeEpochStore = epochStore.subscribe?.((next) => {
    transitions.run(() => followStoredEpoch(next));
  });

  const ensureNow = (
    principal: string | null,
    createIfMissing: boolean,
  ): CacheEpoch | null => {
    if (isConnectionDisabled(state) || isConnectionClosed(state)) return null;
    const stored = epochStore.read();
    const resolution = resolveTargetEpoch({
      stored,
      schemaVersion,
      principal,
      tokenState: auth.tokenState(),
      now: now(),
    });
    if (resolution.action === "hold") {
      if (
        principal === null &&
        auth.tokenState() !== "unparsable" &&
        auth.tokenState() !== "unreadable"
      ) {
        teardownEpoch(false);
        onEpochChange?.(null);
      }
      return null;
    }
    const target = resolution.epoch;
    if (!target) return null;
    const current = connectionEpoch(state);
    if (
      current &&
      target.principal === current.principal &&
      compareEpochOrder(target, current) < 0
    )
      return current;
    if (resolution.action === "create") {
      if (!createIfMissing && target.principal !== null) return null;
      if (!writeEpochOrDisable(target)) return null;
    }
    if (target.principal === null) {
      teardownEpoch(false);
      onEpochChange?.(null);
      return null;
    }
    attachToEpoch(target);
    return connectionEpoch(state);
  };

  return {
    ensureActiveEpoch(principal, createIfMissing) {
      if (transitions.isRunning()) return null;
      let result: CacheEpoch | null = null;
      transitions.run(() => {
        result = ensureNow(principal, createIfMissing);
      });
      return result;
    },

    send<K extends SqliteWorkerOp>(
      epoch: CacheEpoch,
      principal: string | null,
      op: K,
      payload: SqliteWorkerPayloads[K],
    ): Promise<SqliteWorkerResults[K]> {
      const id = epochId(epoch);
      const deadline = now() + workerTimeoutMs;
      const reqId = createId();

      const current = connectionEpoch(state);
      if (
        !isConnectionClosed(state) &&
        !isConnectionDisabled(state) &&
        current &&
        epochId(current) === id &&
        rpc.currentTargetWorkerId()
      ) {
        return rpc.enqueueAndDispatch({
          epoch,
          principal,
          op,
          payload,
          reqId,
          deadline,
        }) as Promise<SqliteWorkerResults[K]>;
      }

      return rpc.waitForReadyOrTimeout(id, deadline).then((readyOutcome) => {
        if (readyOutcome === "timeout") {
          rotateToNextGeneration(epoch, "holder-hung");
          throw new WorkerRpcError(
            "timeout",
            "SQLite worker discovery timed out",
          );
        }
        if (readyOutcome === "closed") {
          throw new WorkerRpcError("closed", "SQLite worker epoch closed");
        }
        return rpc.enqueueAndDispatch({
          epoch,
          principal,
          op,
          payload,
          reqId,
          deadline,
        }) as Promise<SqliteWorkerResults[K]>;
      });
    },

    handleEpochFailure,

    rotateForPurge(keepPrincipal) {
      transitions.run(() => {
        if (isConnectionClosed(state)) return;
        const wasAccountDisabled =
          state.kind === "disabled" && state.scope === "account";
        const current = connectionEpoch(state) ?? epochStore.read();
        teardownEpoch(false);
        dispatch({ type: "purge" });
        onEpochChange?.(null);
        unhealthyRotations = 0;
        if (wasAccountDisabled) onSqliteRecovered?.();
        writeEpochOrDisable({
          schemaVersion,
          accountEpoch: (current?.accountEpoch ?? 0) + 1,
          generation: 1,
          principal: keepPrincipal,
          updatedAt: now(),
        });
      });
    },

    close() {
      transitions.run(
        () => {
          if (isConnectionClosed(state)) return;
          unsubscribeEpochStore?.();
          teardownEpoch(true, true);
          onEpochChange?.(null);
        },
        { essential: true },
      );
    },

    currentEpoch() {
      return connectionEpoch(state) ?? epochStore.read();
    },

    activeEpoch() {
      return connectionEpoch(state);
    },

    holdsLock() {
      return connectionHoldsLock(state);
    },
  };
}
