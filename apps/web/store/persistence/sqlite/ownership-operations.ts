import {
  acquireCacheLock,
  CACHE_OWNER_LOCK,
  OWNER_READ_TIMEOUT_MS,
  within,
} from "./cache-locks";
import {
  freshEpoch,
  nextOwner,
  OwnershipError,
  publishEpoch,
  readEpoch,
  readToken,
  sameOwner,
  TokenResolveTimeout,
  type AttachedAccount,
  type CacheAuth,
  type CacheOwnerJournal,
  type EpochDirectories,
  type OwnerRecord,
} from "./epoch-ownership";
import {
  sameEpoch,
  type CacheEpoch,
  type EpochStore,
  type LockAdapter,
} from "./protocol";
import type { PurgeRequest } from "./connection-machine";

export type OwnershipDeps = {
  auth: CacheAuth;
  journal: CacheOwnerJournal;
  epochStore: EpochStore;
  directories: EpochDirectories | null;
  locks: LockAdapter | null;
  schemaVersion: number;
  now(): number;
  ownerTimeoutMs?: number;
  onOwnerResolved?(reused: boolean): void;
};

export function createOwnershipOperations(deps: OwnershipDeps) {
  const { auth, journal, epochStore, directories, locks, schemaVersion, now } =
    deps;
  const ownerTimeout = deps.ownerTimeoutMs ?? OWNER_READ_TIMEOUT_MS;

  const underLock = async <T>(
    signal: AbortSignal,
    run: (signal: AbortSignal) => Promise<T>,
  ) => {
    const lease =
      locks &&
      (await acquireCacheLock(locks, CACHE_OWNER_LOCK, signal, {
        deadline: { ms: ownerTimeout, error: new OwnershipError("ownerBusy") },
      }));
    try {
      signal.throwIfAborted();
      return await run(signal);
    } finally {
      lease?.release();
    }
  };

  const readOwner = (signal: AbortSignal) =>
    within(
      signal,
      ownerTimeout,
      new OwnershipError("idbBlocked"),
      async (attempt) => {
        try {
          return await journal.read(attempt);
        } catch (error) {
          attempt.throwIfAborted();
          if (error instanceof OwnershipError) throw error;
          throw new OwnershipError("idbUnavailable", { cause: error });
        }
      },
    );

  const resolveToken = async (signal: AbortSignal) => {
    await within(
      signal,
      ownerTimeout,
      new TokenResolveTimeout("Token resolution timed out"),
      () => auth.resolve(),
    );
    const token = auth.read();
    readToken(auth, token.principal);
    if (!token.principal && auth.snapshot())
      throw new OwnershipError("changed");
    return token.principal;
  };

  function updateOwner(
    signal: AbortSignal,
    readPrincipal: () => string | null,
    stored: CacheEpoch | null,
    force: boolean,
  ) {
    return within(
      signal,
      ownerTimeout,
      new OwnershipError("idbBlocked"),
      async (attempt) => {
        let expected = locks
          ? undefined
          : { record: await journal.read(attempt) };
        for (let retry = 0; retry < 3; retry++) {
          attempt.throwIfAborted();
          let matched = false;
          let reused = false;
          const result = await journal.update(
            attempt,
            (record) => {
              attempt.throwIfAborted();
              const principal = readPrincipal();
              if (expected && !sameOwner(record, expected.record)) return null;
              matched = true;
              if (
                record &&
                record.principal === principal &&
                !force &&
                (!stored ||
                  stored.schemaVersion > schemaVersion ||
                  stored.accountEpoch <= record.accountEpoch)
              ) {
                reused = true;
                return null;
              }
              return {
                record: nextOwner(principal, record, stored, schemaVersion),
                removeOtherAccounts: true,
              };
            },
            expected,
          );
          if (matched && result) return { owner: result, reused };
          expected = { record: result };
        }
        throw new OwnershipError("ownerBusy");
      },
    );
  }

  return {
    underLock,
    readOwner,
    resolveToken,
    async resolveEpoch(
      signal: AbortSignal,
      hooks: {
        recover(
          owner: OwnerRecord,
          stored: CacheEpoch | null,
          signal: AbortSignal,
        ): Promise<CacheEpoch | null>;
        onFallback(account: AttachedAccount): void;
        publishRestarts?: number;
      },
    ): Promise<CacheEpoch | null> {
      for (let retry = hooks.publishRestarts ?? 0; retry < 3; retry++) {
        const principal = await resolveToken(signal);
        if (!principal) return null;
        try {
          return await underLock(signal, async (attempt) => {
            readToken(auth, principal);
            let stored: CacheEpoch | null = null;
            let inaccessible = false;
            try {
              stored = readEpoch(epochStore);
            } catch {
              inaccessible = true;
            }
            const { owner, reused } = await updateOwner(
              attempt,
              () => readToken(auth, principal).principal,
              stored,
              false,
            );
            deps.onOwnerResolved?.(reused);
            readToken(auth, principal);
            const attachment =
              sameOwner(stored, owner) && stored
                ? stored
                : { ...owner, generation: 0, copyLineage: 0 };
            try {
              if (!locks || !directories) throw new OwnershipError("opfs");
              if (inaccessible) throw new OwnershipError("epochStore");
              if (
                stored?.schemaVersion === schemaVersion &&
                sameOwner(stored, owner)
              )
                return stored;
              if (stored && stored.schemaVersion > schemaVersion)
                throw new OwnershipError("schemaNewer");
              if (reused) {
                const recovered = await hooks.recover(owner, stored, attempt);
                if (recovered) return recovered;
              }
              const target = await within(
                attempt,
                ownerTimeout,
                new OwnershipError("opfs"),
                () =>
                  freshEpoch(directories, stored, schemaVersion, owner, now()),
              );
              publishEpoch(epochStore, stored, target, attempt, () =>
                readToken(auth, principal),
              );
              return target;
            } catch (error) {
              if (
                error instanceof OwnershipError &&
                ([
                  "opfs",
                  "opfsQuota",
                  "epochStore",
                  "schemaNewer",
                  "panelNoOwner",
                ].includes(error.reason) ||
                  (error.reason === "restart" && retry === 2))
              )
                hooks.onFallback(attachment);
              throw error;
            }
          });
        } catch (error) {
          if (!(error instanceof OwnershipError) || error.reason !== "restart")
            throw error;
        }
      }
      throw new OwnershipError("epochStore");
    },
    async confirm(epoch: CacheEpoch, signal: AbortSignal) {
      auth.check();
      return underLock(signal, async (attempt) => {
        readToken(auth, epoch.principal);
        const owner = await readOwner(attempt);
        readToken(auth, epoch.principal);
        if (
          !sameOwner(owner, epoch) ||
          !sameEpoch(readEpoch(epochStore), epoch)
        )
          throw new OwnershipError("restart");
      });
    },
    async commitPurge(
      request: PurgeRequest,
      signal: AbortSignal,
      stored: CacheEpoch | null,
    ): Promise<OwnerRecord> {
      const readPrincipal = () => {
        const token = auth.read();
        const ownUnreadable =
          request.kind !== "reset" && token.principal === request.principal;
        if (
          token.state === "unparsable" ||
          (token.state === "unreadable" && !ownUnreadable)
        )
          throw new OwnershipError("tokenHold");
        if (request.kind === "reset" && token.principal !== request.principal)
          throw new OwnershipError("changed");
        return token.principal;
      };
      readPrincipal();
      return (await updateOwner(signal, readPrincipal, stored, true)).owner;
    },
  };
}
