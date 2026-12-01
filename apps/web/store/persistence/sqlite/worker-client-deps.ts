import type { BrowserCacheTracker } from "./browser-transport";
import type { CursorBackingState } from "./cursor-backing";
import type { EpochDirectories } from "./epoch-ownership";
import type { JournalBridge } from "./journal-bridge";
import type {
  CacheEpoch,
  ChannelTransport,
  EpochStore,
  LockAdapter,
  WorkerSpawner,
} from "./protocol";

export type SqliteWorkerClientDeps = {
  auth: BrowserCacheTracker;
  directories?: EpochDirectories | null;
  panel?: boolean;
  warmSpare?: boolean;
  schemaVersion: number;
  epochStore: EpochStore;
  locks: LockAdapter | null;
  channelTransport: ChannelTransport | null;
  spawnWorker: WorkerSpawner;
  opfsSupported: () => boolean;
  journal: JournalBridge;
  workerTimeoutMs?: number;
  now?: () => number;
  createId?: () => string;
  onFallbackToMemory?: (reason: string) => void;
  onGenerationRotated?: (epoch: CacheEpoch) => void;
  cursorState?: () => CursorBackingState;
  canPrepareEmpty?: () => boolean;
  onDetach?: (task: Promise<void>) => void;
  onConnectionState?: (
    state: import("./connection-machine").ConnectionState,
  ) => void;
  onAccountClear?: (keepDispatch: boolean) => void;
};
