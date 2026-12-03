import * as fs from "fs";
import type { ConversationCache } from "./daemon-commands/dependencies.js";
import { writeFileAtomic, writeFileAtomicAsync } from "./fsAtomic.js";
import type { DaemonState } from "./transcript-pass-state.js";

export type CoalescedFileWriter = {
  write(render: () => string | Promise<string>): Promise<void>;
  idle(): Promise<void>;
  dirty(): boolean;
  writeSync(text: string): void;
};

export function createCoalescedFileWriter(
  file: string,
  opts: {
    mode?: number;
    onCommitted?: (text: string) => void | Promise<void>;
    onError?: (err: unknown) => void;
  } = {},
): CoalescedFileWriter {
  let next: (() => string | Promise<string>) | null = null;
  let nextWaiters: (() => void)[] = [];
  let running: Promise<void> | null = null;
  let syncWrites = 0;

  const drain = async (): Promise<void> => {
    await Promise.resolve();
    try {
      while (next) {
        const render = next;
        const waiters = nextWaiters;
        next = null;
        nextWaiters = [];
        const syncWritesAtStart = syncWrites;
        try {
          const text = await render();
          const committed = await writeFileAtomicAsync(file, text, {
            mode: opts.mode,
            commitIf: () => syncWrites === syncWritesAtStart,
          });
          if (committed) await opts.onCommitted?.(text);
        } catch (err) {
          opts.onError?.(err);
        } finally {
          for (const resolve of waiters) resolve();
        }
      }
    } finally {
      running = null;
    }
  };

  return {
    write(render) {
      next = render;
      const done = new Promise<void>((resolve) => nextWaiters.push(resolve));
      running ??= drain().catch(() => undefined);
      return done;
    },
    idle: () => running ?? Promise.resolve(),
    dirty: () => running !== null || next !== null,
    writeSync(text) {
      const superseded = nextWaiters;
      next = null;
      nextWaiters = [];
      try {
        writeFileAtomic(file, text, { mode: opts.mode });
        syncWrites++;
      } finally {
        for (const resolve of superseded) resolve();
      }
    },
  };
}

const DAEMON_STATE_MEMO_MS = 1_000;

const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

export type DaemonStateFile = {
  read(opts?: { fresh?: boolean }): DaemonState;
  save(updates: Partial<DaemonState>): void;
  idle(): Promise<void>;
  flushSync(): void;
};

export function createDaemonStateFile(
  file: string,
  log: (line: string) => void,
): DaemonStateFile {
  let memo: { state: DaemonState; at: number } | null = null;
  let unwritten: Partial<DaemonState> = {};
  let inflight: Partial<DaemonState> = {};
  const writer = createCoalescedFileWriter(file, {
    mode: 0o600,
    onCommitted: () => {
      inflight = {};
    },
    onError: (err) => {
      unwritten = { ...inflight, ...unwritten };
      inflight = {};
      log(`Failed to write daemon state: ${errorText(err)}`);
    },
  });

  const hasUnsaved = (): boolean =>
    Object.keys(inflight).length > 0 || Object.keys(unwritten).length > 0;

  function readDaemonStateFile(): DaemonState {
    if (!fs.existsSync(file)) return {};
    try {
      return JSON.parse(fs.readFileSync(file, "utf-8")) as DaemonState;
    } catch {
      return {};
    }
  }

  async function readDaemonStateFileAsync(): Promise<DaemonState> {
    try {
      return JSON.parse(
        await fs.promises.readFile(file, "utf-8"),
      ) as DaemonState;
    } catch {
      return {};
    }
  }

  const withUnsaved = (state: DaemonState): DaemonState =>
    hasUnsaved() ? { ...state, ...inflight, ...unwritten } : state;

  function readDaemonState(opts?: { fresh?: boolean }): DaemonState {
    if (!opts?.fresh && memo && Date.now() - memo.at < DAEMON_STATE_MEMO_MS)
      return withUnsaved(memo.state);
    const state = readDaemonStateFile();
    memo = { state, at: Date.now() };
    return withUnsaved(state);
  }

  function saveDaemonState(updates: Partial<DaemonState>): void {
    unwritten = { ...unwritten, ...updates };
    void writer.write(async () => {
      inflight = { ...inflight, ...unwritten };
      unwritten = {};
      const state = {
        ...(await readDaemonStateFileAsync()),
        ...inflight,
        timestamp: Date.now(),
      };
      memo = { state, at: Date.now() };
      return JSON.stringify(state);
    });
  }

  function flushDaemonStateSync(): void {
    if (!hasUnsaved()) return;
    const state = {
      ...readDaemonStateFile(),
      ...inflight,
      ...unwritten,
      timestamp: Date.now(),
    };
    try {
      writer.writeSync(JSON.stringify(state));
      inflight = {};
      unwritten = {};
      memo = { state, at: Date.now() };
    } catch (err) {
      log(`Failed to write daemon state: ${errorText(err)}`);
    }
  }

  return {
    read: readDaemonState,
    save: saveDaemonState,
    idle: () => writer.idle(),
    flushSync: flushDaemonStateSync,
  };
}

export type ConversationCacheFile = {
  read(): ConversationCache;
  save(cache: ConversationCache): void;
  idle(): Promise<void>;
  flushSync(): void;
};

export function createConversationCacheFile(
  file: string,
  log: (line: string) => void,
): ConversationCacheFile {
  let memo: { data: ConversationCache; mtimeMs: number; size: number } | null =
    null;
  let unsaved: ConversationCache | null = null;
  let saves = 0;
  let writing: { data: ConversationCache; save: number } | null = null;
  const writer = createCoalescedFileWriter(file, {
    mode: 0o600,
    onCommitted: async (text) => {
      const written = writing;
      writing = null;
      if (!written) return;
      try {
        const stat = await fs.promises.stat(file);
        memo =
          stat.size === Buffer.byteLength(text)
            ? { data: written.data, mtimeMs: stat.mtimeMs, size: stat.size }
            : null;
      } catch {
        memo = null;
      }
      if (written.save === saves) unsaved = null;
    },
    onError: (err) => {
      writing = null;
      log(`Failed to write conversation cache: ${errorText(err)}`);
    },
  });

  function readConversationCache(): ConversationCache {
    if (unsaved) return unsaved;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      return {};
    }
    if (memo && memo.mtimeMs === stat.mtimeMs && memo.size === stat.size)
      return memo.data;
    try {
      const data = JSON.parse(
        fs.readFileSync(file, "utf-8"),
      ) as ConversationCache;
      memo = { data, mtimeMs: stat.mtimeMs, size: stat.size };
      return data;
    } catch {
      return {};
    }
  }

  function saveConversationCache(cache: ConversationCache): void {
    unsaved = cache;
    const save = ++saves;
    void writer.write(() => {
      writing = { data: cache, save };
      return JSON.stringify(cache);
    });
  }

  function flushConversationCacheSync(): void {
    if (!unsaved) return;
    try {
      writer.writeSync(JSON.stringify(unsaved));
      writing = null;
      unsaved = null;
      memo = null;
    } catch (err) {
      log(`Failed to write conversation cache: ${errorText(err)}`);
    }
  }

  return {
    read: readConversationCache,
    save: saveConversationCache,
    idle: () => writer.idle(),
    flushSync: flushConversationCacheSync,
  };
}
