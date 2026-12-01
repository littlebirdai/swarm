import type { CacheAuth } from "./epoch-ownership";
import type { WorkerConnection } from "./worker-connection";
import {
  epochDirectory,
  parseCacheEpoch,
  SQLITE_EPOCH_STORAGE_KEY,
  type EpochStore,
  type LockAdapter,
  type WorkerSpawner,
} from "./protocol";

export function browserEpochStore(): EpochStore {
  return {
    read: () => parseCacheEpoch(localStorage.getItem(SQLITE_EPOCH_STORAGE_KEY)),
    write(epoch) {
      localStorage.setItem(SQLITE_EPOCH_STORAGE_KEY, JSON.stringify(epoch));
    },
    subscribe(listener) {
      const handle = (event: StorageEvent) => {
        if (event.key === null || event.key === SQLITE_EPOCH_STORAGE_KEY)
          listener(parseCacheEpoch(event.newValue));
      };
      if (typeof window === "undefined") return () => {};
      const target = window;
      target.addEventListener("storage", handle);
      return () => target.removeEventListener("storage", handle);
    },
  };
}

export function browserLocks(): LockAdapter | null {
  if (!globalThis.navigator?.locks?.request) return null;
  return {
    async request(name, signal, acquired, mode = "exclusive") {
      await navigator.locks.request(name, { mode, signal }, acquired);
    },
  };
}

export const spawnBrowserWorker: WorkerSpawner = (_epoch, receive, crash) => {
  const worker = new Worker(new URL("./worker.ts", import.meta.url), {
    type: "module",
  });
  worker.onmessage = (event) => receive(event.data);
  worker.onerror = (event) => crash(event.message);
  worker.onmessageerror = () =>
    crash("SQLite worker message could not be decoded");
  return worker;
};

type EpochDirectory = Pick<
  import("./protocol").CacheEpoch,
  "schemaVersion" | "accountEpoch" | "generation"
>;

export function browserEpochDirectories() {
  if (
    !globalThis.navigator?.storage?.getDirectory ||
    typeof Worker === "undefined"
  )
    return null;
  const root = () =>
    navigator.storage.getDirectory() as Promise<
      FileSystemDirectoryHandle & {
        entries(): AsyncIterable<[string, FileSystemHandle]>;
      }
    >;
  return {
    async list() {
      const names: string[] = [];
      for await (const [name, handle] of (await root()).entries())
        if (handle.kind === "directory") names.push(name);
      return names;
    },
    async remove(epoch: EpochDirectory) {
      const directory = await root();
      for (const delay of [0, 40, 120]) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        try {
          await directory.removeEntry(epochDirectory(epoch).slice(1), {
            recursive: true,
          });
          return;
        } catch (error) {
          if (error instanceof DOMException && error.name === "NotFoundError")
            return;
          if (delay === 120) throw error;
        }
      }
    },
  };
}

type AuthTracker = import("@platform/auth/web").AuthPrincipalTracker;
export type BrowserCacheTracker = Pick<
  AuthTracker,
  "current" | "resolve" | "tokenState" | "epoch"
> &
  Partial<
    Pick<
      AuthTracker,
      "check" | "snapshot" | "subscribe" | "subscribeTokenState"
    >
  >;
export function browserCacheAuth(
  tracker: BrowserCacheTracker,
): import("./epoch-ownership").CacheAuth {
  return {
    read() {
      const principal = tracker.current();
      return { principal, state: tracker.tokenState() };
    },
    resolve: tracker.resolve,
    snapshot: tracker.snapshot ?? tracker.current,
    epoch: tracker.epoch,
    check: tracker.check ?? (() => {}),
    subscribe(listener) {
      const principal = tracker.subscribe?.(({ source, previous, next }) =>
        listener("tokenChanged", source, { previous, next }),
      );
      const token = tracker.subscribeTokenState?.(({ tokenState, source }) =>
        listener(
          tokenState === "unreadable" || tokenState === "unparsable"
            ? "tokenHeld"
            : "tokenReleased",
          source,
        ),
      );
      return () => {
        principal?.();
        token?.();
      };
    },
  };
}

export function bindCacheLifecycle(
  connection: WorkerConnection,
  auth: CacheAuth,
  onDetach: (task?: Promise<void>) => void = () => {},
) {
  const target = window;
  const page = typeof document === "undefined" ? null : document;
  let detaching: Promise<void> | undefined;
  let lifecycleEvent = 0;
  const hide = () => {
    lifecycleEvent++;
    if (detaching) return;
    const task = Promise.withResolvers<void>();
    detaching = task.promise;
    onDetach(detaching);
    void connection.pagehide().then(task.resolve, task.reject);
  };
  const resume = () => {
    const event = ++lifecycleEvent;
    const pending = detaching;
    const wake = () => {
      if (event !== lifecycleEvent) return;
      detaching = undefined;
      onDetach();
      connection.resume();
    };
    if (pending && connection.snapshot().kind === "draining")
      void pending.then(wake);
    else wake();
  };
  const visibility = () => {
    auth.check();
    if (page?.visibilityState === "hidden") connection.visibilityHidden();
  };
  target.addEventListener("pagehide", hide);
  target.addEventListener("pageshow", resume);
  target.addEventListener("focus", auth.check);
  page?.addEventListener("freeze", hide);
  page?.addEventListener("resume", resume);
  page?.addEventListener("visibilitychange", visibility);
  return () => {
    lifecycleEvent++;
    target.removeEventListener("pagehide", hide);
    target.removeEventListener("pageshow", resume);
    target.removeEventListener("focus", auth.check);
    page?.removeEventListener("freeze", hide);
    page?.removeEventListener("resume", resume);
    page?.removeEventListener("visibilitychange", visibility);
  };
}
