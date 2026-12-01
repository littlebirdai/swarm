import {
  acquireCacheLock,
  CACHE_OWNER_LOCK,
  type LockLease,
} from "./cache-locks";
import {
  bindResetPublishPolicy,
  connectionEpoch,
  initialConnectionState,
  transitionConnection,
  type ConnectionEvent,
  type ConnectionState,
  type PurgeRequest,
} from "./connection-machine";
import {
  attachmentChange,
  TokenResolveTimeout,
  type AttachedAccount,
  type OwnerRecord,
  OwnershipError,
  peekEpoch,
  readToken,
} from "./epoch-ownership";
import {
  createOwnershipOperations,
  type OwnershipDeps,
} from "./ownership-operations";
import {
  addressedChannelName,
  epochChannelName,
  epochId,
  sameEpoch,
  SQLITE_WORKER_TIMEOUT_MS,
  type CacheEpoch,
  type ResetPreparation,
  type ChannelEndpoint,
  type ChannelTransport,
  type SqliteWorkerAnnouncement,
  type SqliteWorkerOp,
  type SqliteWorkerPayloads,
  type SqliteWorkerResponse,
  type SqliteWorkerResults,
  type WorkerSpawner,
} from "./protocol";
import {
  CACHE_CONTROL_CHANNEL,
  rotateEpoch,
  waitForRotationFallback,
  recoverEpoch,
  quotaMessage,
  type CacheControlMessage,
} from "./rotation";
import { purgeExit, runPurge } from "./purge-operations";
import { createRpcChannelManager, WorkerRpcError } from "./rpc-channel";
import { handleCacheControl } from "./cache-control";
import { openEpochWorker } from "./worker-opening";
import { drainWorker } from "./worker-drain";
import { openWorkerSession } from "./worker-session";
export { WorkerRpcError };
type Session = Awaited<ReturnType<typeof openWorkerSession>>;
export type WorkerConnectionDeps = OwnershipDeps & {
  clientId: string;
  channelTransport: ChannelTransport | null;
  spawnWorker: WorkerSpawner;
  workerTimeoutMs?: number;
  quiesceTimeoutMs?: number;
  copyTimeoutMs?: number;
  fallbackTimeoutMs?: number;
  warmSpare?: boolean;
  panel?: boolean;
  prepareReset?(
    request: PurgeRequest,
    signal: AbortSignal,
  ): Promise<ResetPreparation>;
  onPurgeStart?(request: PurgeRequest): void;
  canPrepareEmpty?(): boolean;
  onAccountClear?(keepDispatch: boolean): void;
  onAttachment?(
    change: ReturnType<typeof attachmentChange>,
    epoch: CacheEpoch,
  ): void;
  onStopServing?(reason: ConnectionEvent["type"], previous: CacheEpoch): void;
  onStateChange?(state: ConnectionState): void;
  onPurgeCommitted?(request: PurgeRequest): void;
  flushBeforeDetach?(): Promise<void>;
};
export type WorkerConnection = ReturnType<typeof createWorkerConnection>;
export function createWorkerConnection(deps: WorkerConnectionDeps) {
  const {
    auth,
    epochStore,
    locks,
    channelTransport,
    schemaVersion,
    clientId,
    now,
  } = deps;
  const workerTimeoutMs = deps.workerTimeoutMs ?? SQLITE_WORKER_TIMEOUT_MS;
  const operations = createOwnershipOperations({
    ...deps,
    directories: channelTransport ? deps.directories : null,
  });
  let state = initialConnectionState(Boolean(deps.warmSpare));
  let work: AbortController | undefined;
  let pendingBoot: Promise<CacheEpoch | null> | undefined;
  let activeSession: Session | undefined;
  let activeLease: LockLease | undefined;
  let epochChannels:
    | { shared: ChannelEndpoint; addressed: ChannelEndpoint }
    | undefined;
  let control: ChannelEndpoint | undefined;
  let unlisten: Array<() => void> = [];
  let requestSequence = 0;
  let drain: Promise<void> | undefined;
  let pendingPurge: Promise<void> | undefined;
  const rpc = createRpcChannelManager({
    clientId,
    channelTransport,
    workerTimeoutMs,
    now,
    getState: () => ({
      closed: state.kind === "closed",
      disabled: state.kind === "memoryOnly",
      activeEpoch: connectionEpoch(state),
      ownedWorker: activeSession?.handle ?? null,
      ownedWorkerId: activeSession?.workerId ?? null,
      ownedWorkerReady:
        (state.kind === "ready" || state.kind === "draining") &&
        state.role === "owner",
      knownWorkerId:
        (state.kind === "ready" || state.kind === "draining") &&
        state.role === "peer"
          ? state.workerId
          : null,
      sharedChannel: epochChannels?.shared ?? null,
    }),
    clearKnownWorker: () => dispatch({ type: "peerClosing" }),
    onTimeout: (epoch) => unhealthy(epoch),
    onWriteLost: (epoch) => unhealthy(epoch),
  });
  function stopWorker(
    reason: ConnectionEvent["type"],
    epoch: CacheEpoch | null,
  ) {
    activeSession?.terminate();
    activeSession = undefined;
    activeLease?.release();
    activeLease = undefined;
    rpc.rejectAll("SQLite epoch stopped serving");
    rpc.closeWorkerOutbox();
    rpc.notifyReadyWaiters();
    epochChannels?.addressed.close();
    epochChannels?.shared.close();
    epochChannels = undefined;
    if (epoch) deps.onStopServing?.(reason, epoch);
  }
  function dispatch(event: ConnectionEvent) {
    const previous = state;
    state = transitionConnection(state, event);
    if (previous === state) return;
    const next = state;
    const oldEpoch = connectionEpoch(previous);
    const nextEpoch = connectionEpoch(next);
    const sameWork =
      (previous.kind === "rotating" &&
        (next.kind === "rotating" || next.kind === "ready")) ||
      (previous.kind === "purging" &&
        next.kind === "purging" &&
        event.type !== "purgeFinished" &&
        (next.request === previous.request || previous.phase === "locked")) ||
      event.type === "lockGranted" ||
      (previous.kind === "workerOpening" && next.kind === "ready") ||
      (previous.kind === "ready" &&
        (next.kind === "ready" || next.kind === "draining")) ||
      (previous.kind === "draining" && next.kind === "draining");
    if (!sameWork) {
      work?.abort();
      work = undefined;
    }
    if (
      oldEpoch &&
      (!sameEpoch(oldEpoch, nextEpoch) ||
        next.kind === "quiesced" ||
        next.kind === "rotating" ||
        event.type === "lockLost" ||
        event.type === "peerClosing" ||
        (event.type === "unhealthy" && next.kind === "workerOpening")) &&
      !(
        previous.kind === "rotating" &&
        (next.kind === "rotating" || next.kind === "ready")
      )
    ) {
      stopWorker(event.type, oldEpoch);
    }
    deps.onStateChange?.(next);
    if (state !== next) return;
    if (next.kind === "purging" && !sameWork) {
      deps.onPurgeStart?.(next.request);
      deps.onAccountClear?.(next.request.kind === "reset");
    } else if (
      next.kind === "purging" &&
      event.type === "purge" &&
      event.request.kind !== "reset"
    ) {
      deps.onAccountClear?.(false);
    }
    if (
      previous.kind === "ownerRead" &&
      previous.releasedToken &&
      event.type === "signedOut" &&
      next.kind === "signedOut" &&
      !previous.clearPending
    )
      deps.onAccountClear?.(false);
    if (event.type === "cacheCleared") deps.onAccountClear?.(true);
    if (
      event.type === "epochChanged" &&
      previous.kind === "memoryOnly" &&
      next.clearPending
    )
      deps.onAccountClear?.(
        previous.attachedAccount?.principal === event.epoch.principal,
      );
    if (
      event.type === "memory" &&
      event.attachment &&
      !previous.clearPending &&
      attachmentChange(previous.attachedAccount, event.attachment) === "account"
    )
      deps.onAccountClear?.(
        previous.attachedAccount?.principal === event.attachment.principal,
      );
    if (
      event.type === "tokenChanged" &&
      (event.source === "sibling" || previous.kind === "purging")
    )
      deps.onAccountClear?.(false);
    if (event.type === "readOwner") {
      const change = attachmentChange(previous.attachedAccount, event.epoch);
      if (change === "account" && !previous.clearPending)
        deps.onAccountClear?.(
          previous.attachedAccount?.principal === event.epoch.principal,
        );
      deps.onAttachment?.(change, event.epoch);
    }
    if (state !== next) return;
    if (next.kind === "draining" && previous.kind !== "draining") {
      drain = drainEpoch(next.epoch, next.role, event.type !== "epochChanged");
    }
    if (sameWork) return;
    switch (next.kind) {
      case "ownerRead":
        startOwnerRead(next);
        break;
      case "workerOpening":
        startOpening(next.epoch);
        break;
      case "rotating":
        startRotation(next.epoch);
        break;
      case "quiesced":
        waitForQuiesce();
        break;
      case "purging":
        startPurge(next.request);
        break;
      case "cold":
      case "closed":
        unbind();
        break;
    }
  }
  const failure = (error: unknown, attachment?: AttachedAccount) => {
    const reason =
      error instanceof OwnershipError ? error.reason : "idbUnavailable";
    if (reason === "tokenHold")
      dispatch({ type: "tokenHeld", source: "sibling" });
    else if (reason === "restart") dispatch({ type: "retryOwner" });
    else if (reason === "changed")
      dispatch({ type: "tokenChanged", source: "sibling" });
    else dispatch({ type: "memory", reason, attachment });
  };
  function startOwnerRead(
    next: Extract<ConnectionState, { kind: "ownerRead" }>,
  ) {
    const attempt = new AbortController();
    work = attempt;
    if (next.waitingFor) {
      const published = peekEpoch(epochStore);
      if (published)
        dispatch({ type: "epochChanged", epoch: published, schemaVersion });
      if (!attempt.signal.aborted)
        void waitForRotationFallback(
          attempt.signal,
          deps.fallbackTimeoutMs,
        ).catch((error) => {
          if (!attempt.signal.aborted) failure(error);
        });
      return;
    }
    let attachment: AttachedAccount | undefined;
    const boot = operations
      .resolveEpoch(attempt.signal, {
        publishRestarts: next.publishRestarts,
        recover: (owner, stored, signal) =>
          recoverEpoch(
            rotationDeps,
            operations,
            owner,
            stored,
            signal,
            state.attachedAccount,
            Boolean(deps.panel),
            (source) => control?.post(quotaMessage(source, clientId)),
          ),
        onFallback: (account) => {
          attachment = account;
        },
      })
      .then((epoch) => {
        if (attempt.signal.aborted) return null;
        dispatch(epoch ? { type: "readOwner", epoch } : { type: "signedOut" });
        return epoch;
      })
      .catch((error: unknown) => {
        if (!attempt.signal.aborted) {
          if (error instanceof TokenResolveTimeout && !auth.snapshot())
            dispatch({ type: "tokenHeld", source: "sibling" });
          else if (error instanceof TokenResolveTimeout)
            dispatch({ type: "memory", reason: "idbBlocked" });
          else failure(error, attachment);
        }
        return null;
      });
    pendingBoot = boot;
    void boot.finally(() => {
      if (pendingBoot === boot) pendingBoot = undefined;
    });
  }
  function openChannels(epoch: CacheEpoch, receive: (data: unknown) => void) {
    if (!channelTransport) throw new OwnershipError("opfs");
    const base = epochChannelName(epoch);
    const shared = channelTransport.open(base, receive);
    try {
      epochChannels = {
        shared,
        addressed: channelTransport.open(
          addressedChannelName(base, clientId),
          receive,
        ),
      };
    } catch (error) {
      shared.close();
      throw error;
    }
  }
  function ready(epoch: CacheEpoch, role: "owner" | "peer", workerId: string) {
    dispatch({ type: "ready", epoch, role, workerId });
    if (state.kind !== "ready" || state.workerId !== workerId) return;
    if (role === "owner")
      control?.post({
        type: "ownerReady",
        epochId: epochId(epoch),
        from: clientId,
      } satisfies CacheControlMessage);
    rpc.notifyReadyWaiters();
  }
  function unhealthy(epoch: CacheEpoch) {
    if (!sameEpoch(connectionEpoch(state), epoch)) return;
    const stored = peekEpoch(epochStore);
    dispatch({
      type: "unhealthy",
      epoch,
      panel: deps.panel,
      schemaNewer: Boolean(stored && stored.schemaVersion > schemaVersion),
    });
  }
  function quota(epoch: CacheEpoch, broadcast: boolean) {
    const report = broadcast && state.kind !== "draining";
    dispatch({ type: "opfsQuota", epochId: epochId(epoch) });
    if (report) control?.post(quotaMessage(epoch, clientId));
  }
  function workerEvent(
    data: unknown,
    epoch: CacheEpoch,
    source: "owner" | "peer",
  ) {
    if (
      !data ||
      typeof data !== "object" ||
      !sameEpoch(connectionEpoch(state), epoch)
    )
      return;
    const msg = data as SqliteWorkerAnnouncement | SqliteWorkerResponse;
    if (msg.epochId !== epochId(epoch)) return;
    if (msg.type === "quota-exceeded") {
      if (
        state.kind === "ready" &&
        state.role === "peer" &&
        state.workerId !== msg.workerId
      )
        return;
      quota(epoch, source === "owner");
      return;
    }
    if (
      state.kind === "workerOpening" &&
      source === "owner" &&
      (msg.type === "worker-closing" || msg.type === "worker-epoch-failed")
    ) {
      unhealthy(epoch);
      return;
    }
    const expected =
      (state.kind === "ready" || state.kind === "draining") &&
      state.role === source
        ? state.workerId
        : null;
    if (!expected || expected !== msg.workerId) return;
    if (msg.type === "response") {
      rpc.handleResponse(msg);
      if (msg.ok) dispatch({ type: "healthy", epoch });
    } else if (state.kind === "draining") {
      if (msg.type === "worker-epoch-failed") dispatch({ type: "drainDone" });
    } else if (msg.type === "worker-opfs-missing") {
      dispatch({ type: "memory", reason: "opfs", attachment: epoch });
    } else if (msg.type === "worker-closing" && source === "peer") {
      rpc.rejectWritesForEpoch(epochId(epoch), "SQLite peer closed");
      if (state.kind === "ready") dispatch({ type: "peerClosing" });
    } else if (
      msg.type === "worker-closing" ||
      msg.type === "worker-epoch-failed"
    ) {
      unhealthy(epoch);
    }
  }
  function startOpening(epoch: CacheEpoch) {
    const attempt = new AbortController();
    work = attempt;
    openEpochWorker({
      epoch,
      epochStore,
      locks: deps.panel ? null : locks,
      signal: attempt.signal,
      timeoutMs: workerTimeoutMs,
      spawn: deps.spawnWorker,
      confirm: () => operations.confirm(epoch, attempt.signal),
      listen: (receive) => openChannels(epoch, receive),
      discover: () => rpc.sendDiscover(epochId(epoch)),
      discoverable: () => state.kind === "workerOpening",
      onMessage: (data, role) => workerEvent(data, epoch, role),
      onCrash() {
        if (state.kind === "draining") dispatch({ type: "drainDone" });
        else unhealthy(epoch);
      },
      onLease(lease) {
        activeLease = lease;
        if (state.kind === "ready" && state.role === "peer") {
          rpc.rejectWritesForEpoch(
            epochId(epoch),
            "SQLite peer lost ownership",
          );
          if (!attempt.signal.aborted) dispatch({ type: "lockGranted", epoch });
        }
        watchLease(lease, epoch);
      },
      onSession: (session) => {
        activeSession = session;
      },
      onReady: (role, workerId) => ready(epoch, role, workerId),
      onFailure(error) {
        if (error instanceof WorkerRpcError) {
          if (error.code === "quota-exceeded") quota(epoch, true);
          else if (error.code === "opfs-missing")
            dispatch({ type: "memory", reason: "opfs" });
          else if (deps.panel)
            dispatch({ type: "memory", reason: "panelNoOwner" });
          else unhealthy(epoch);
        } else failure(error);
      },
    });
  }
  function waitForQuiesce() {
    if (!locks) return;
    const attempt = new AbortController();
    work = attempt;
    void acquireCacheLock(locks, CACHE_OWNER_LOCK, attempt.signal, {
      mode: "shared",
    }).then(
      (lease) => {
        lease.release();
        if (!attempt.signal.aborted) dispatch({ type: "quiesceEnded" });
      },
      (error: unknown) => {
        if (!attempt.signal.aborted) failure(error);
      },
    );
  }
  const rotationDeps = {
    ...deps,
    quiesce(source: CacheEpoch) {
      control?.post({
        type: "quiesce",
        epochId: epochId(source),
        from: clientId,
      } satisfies CacheControlMessage);
    },
    prepare(
      target: CacheEpoch,
      published: CacheEpoch,
      source: CacheEpoch | undefined,
      signal: AbortSignal,
      reset?: ResetPreparation,
    ) {
      return openWorkerSession(
        deps.spawnWorker,
        {
          type: "init",
          epoch: target,
          copyFrom: source,
          publishedEpoch: published,
          unpublished: true,
          reset,
        },
        signal,
        (data) => workerEvent(data, target, "owner"),
        () => {
          if (isDraining(target)) dispatch({ type: "drainDone" });
          else unhealthy(target);
        },
      );
    },
  };
  function startRotation(source: CacheEpoch) {
    const attempt = new AbortController();
    work = attempt;
    void rotateEpoch(rotationDeps, operations, source, attempt.signal, {
      canPrepareEmpty: deps.canPrepareEmpty,
      onLock: () => dispatch({ type: "rotationPhase", phase: "quiesce" }),
      onQuiesced: () => dispatch({ type: "rotationPhase", phase: "copy" }),
      onCopyFail() {
        dispatch({ type: "copyFail" });
        return state.unhealthy;
      },
    })
      .then(async (result) => {
        if (!result) return dispatch({ type: "awaitRotation", epoch: source });
        if (attempt.signal.aborted) {
          result.worker.terminate();
          result.lease.release();
          return;
        }
        const previous = state.attachedAccount;
        activeSession = result.worker;
        activeLease = result.lease;
        openChannels(result.epoch, (data) =>
          workerEvent(data, result.epoch, "peer"),
        );
        deps.onAttachment?.(
          attachmentChange(previous, result.epoch),
          result.epoch,
        );
        if (attempt.signal.aborted) return;
        result.worker.publish();
        ready(result.epoch, "owner", result.worker.workerId);
        watchLease(result.lease, result.epoch);
      })
      .catch((error: unknown) => {
        if (attempt.signal.aborted) return;
        if (error instanceof WorkerRpcError && error.code === "quota-exceeded")
          quota(source, true);
        else failure(error);
      });
  }
  function startPurge(request: PurgeRequest) {
    const attempt = new AbortController();
    work = attempt;
    let committed: OwnerRecord | undefined;
    const finish = (error?: unknown) => {
      if (state.kind === "purging" && work === attempt)
        finishPurge(request, committed, error);
    };
    pendingPurge = runPurge(rotationDeps, operations, request, attempt.signal, {
      prepareReset: deps.prepareReset,
      canUseOpfs: Boolean(channelTransport),
      onLocked: () => dispatch({ type: "purgeLocked" }),
      onCommitted(owner) {
        committed = owner;
        deps.onPurgeCommitted?.(request);
      },
    }).then(() => finish(), finish);
  }
  function finishPurge(
    request: PurgeRequest,
    committed: OwnerRecord | undefined,
    error?: unknown,
  ) {
    if (state.kind !== "purging") return;
    const token = auth.read();
    if (
      request.kind === "reset" &&
      committed &&
      token.principal === request.principal &&
      token.principal
    ) {
      control?.post({
        type: "cacheCleared",
        from: clientId,
        accountEpoch: committed.accountEpoch,
        principal: token.principal,
      } satisfies CacheControlMessage);
    }
    dispatch({
      type: "purgeFinished",
      ...purgeExit(token, state.waiting, error, committed),
    });
  }
  function watchLease(lease: LockLease, epoch: CacheEpoch) {
    void lease.lost.then(() => {
      if (activeLease !== lease) return;
      rpc.rejectWritesForEpoch(epochId(epoch), "SQLite epoch lock lost");
      if (activeLease === lease) dispatch({ type: "lockLost" });
    });
  }
  function drainEpoch(
    epoch: CacheEpoch,
    role: "owner" | "peer",
    flush: boolean,
  ) {
    const attempt = work;
    return drainWorker({
      isCurrent: () => work === attempt && isDraining(epoch),
      flush: flush ? deps.flushBeforeDetach : undefined,
      close: role === "owner" ? () => activeSession?.close() : undefined,
      done: () => dispatch({ type: "drainDone" }),
    });
  }
  function unbind() {
    control?.close();
    control = undefined;
    for (const unsubscribe of unlisten) unsubscribe();
    unlisten = [];
  }
  function requestPurge(request: PurgeRequest) {
    if (state.kind === "warmSpare" || state.kind === "closed") return;
    const { state: token } = auth.read();
    dispatch({
      type: "purge",
      request: bindResetPublishPolicy(request, state),
      token:
        token === "unreadable" || token === "unparsable" ? token : "readable",
    });
  }
  function listen() {
    try {
      control = channelTransport?.open(CACHE_CONTROL_CHANNEL, (data) =>
        handleCacheControl(data, {
          clientId,
          current: () => state,
          auth,
          dispatch,
          discover: rpc.sendDiscover,
          post: (message) => control?.post(message),
        }),
      );
    } catch {}
    const store = epochStore.subscribe?.((epoch) =>
      dispatch(
        epoch
          ? { type: "epochChanged", epoch, schemaVersion }
          : { type: "storageCleared" },
      ),
    );
    const token = auth.subscribe?.((type, source, change) => {
      if (
        type === "tokenChanged" &&
        source === "own" &&
        change?.previous !== null
      ) {
        const principal = change ? change.next : auth.read().principal;
        requestPurge({ kind: principal ? "switch" : "signOut", principal });
      } else {
        dispatch({
          type,
          source,
          change,
        });
      }
    });
    unlisten = [store, token].filter(
      (unsubscribe) => unsubscribe !== undefined,
    );
  }
  const isDraining = (epoch: CacheEpoch) =>
    state.kind === "draining" && sameEpoch(state.epoch, epoch);
  if (!deps.warmSpare) listen();
  return {
    snapshot: () => state,
    activeEpoch: () =>
      state.kind === "ready" ||
      state.kind === "workerOpening" ||
      state.kind === "draining"
        ? state.epoch
        : null,
    currentEpoch: () => connectionEpoch(state) ?? peekEpoch(epochStore),
    holdsLock: () => state.kind === "ready" && state.role === "owner",
    ensureActiveEpoch(): Promise<CacheEpoch | null> {
      if (state.kind === "cold") {
        if (unlisten.length === 0 && !control) listen();
        dispatch({ type: "boot" });
      }
      const available =
        state.kind === "ready" || state.kind === "workerOpening"
          ? state.epoch
          : null;
      return pendingBoot ?? Promise.resolve(available);
    },
    async send<K extends SqliteWorkerOp>(
      epoch: CacheEpoch,
      principal: string | null,
      op: K,
      payload: SqliteWorkerPayloads[K],
    ): Promise<SqliteWorkerResults[K]> {
      const authEpoch = auth.epoch();
      const id = epochId(epoch);
      const deadline = now() + workerTimeoutMs;
      readToken(auth, principal);
      if (!sameEpoch(connectionEpoch(state), epoch))
        throw new WorkerRpcError("closed", "SQLite epoch is inactive");
      if (state.kind === "workerOpening")
        await rpc.waitForReadyOrTimeout(id, deadline);
      if (
        auth.epoch() !== authEpoch ||
        (state.kind !== "ready" && state.kind !== "draining") ||
        !sameEpoch(state.epoch, epoch)
      )
        throw new WorkerRpcError("closed", "SQLite epoch stopped serving");
      readToken(auth, principal);
      const result = await rpc.enqueueAndDispatch({
        epoch,
        principal,
        op,
        payload,
        reqId: `${clientId}:${++requestSequence}`,
        deadline,
      });
      readToken(auth, principal);
      if (
        auth.epoch() !== authEpoch ||
        (state.kind !== "ready" && state.kind !== "draining") ||
        !sameEpoch(connectionEpoch(state), epoch)
      )
        throw new WorkerRpcError(
          "closed",
          "SQLite answer belongs to an inactive epoch",
        );
      return result as SqliteWorkerResults[K];
    },
    handleEpochFailure(epoch: CacheEpoch, full = false) {
      if (full) quota(epoch, state.kind === "ready" && state.role === "owner");
      else unhealthy(epoch);
    },
    purge(request: PurgeRequest) {
      requestPurge(request);
      return pendingPurge;
    },
    claim() {
      if (state.kind !== "warmSpare") return;
      listen();
      dispatch({ type: "claim" });
    },
    async pagehide() {
      if (state.kind === "ready") {
        dispatch({ type: "drain", exit: "cold" });
        await drain;
      } else dispatch({ type: "pagehide" });
    },
    resume() {
      if (state.kind === "closed" || state.kind === "warmSpare") return;
      if (unlisten.length === 0 && !control) listen();
      auth.check();
      if (state.kind === "memoryOnly") {
        const epoch = peekEpoch(epochStore);
        if (epoch) dispatch({ type: "epochChanged", epoch, schemaVersion });
      }
      dispatch({ type: "resume" });
    },
    visibilityHidden() {
      void deps.flushBeforeDetach?.().catch(() => {});
    },
    close() {
      if (state.kind === "ready" && state.role === "owner")
        dispatch({ type: "drain", exit: "closed" });
      else dispatch({ type: "close" });
      return drain;
    },
  };
}
