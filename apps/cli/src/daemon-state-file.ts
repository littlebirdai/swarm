import * as fs from "fs";
import { createCoalescedFileWriter } from "./coalesced-file-writer.js";
import type { DaemonState } from "./transcript-pass-state.js";

const DAEMON_STATE_MEMO_MS = 1_000;

export type DaemonStateFile = {
  read(opts?: { fresh?: boolean }): DaemonState;
  save(updates: Partial<DaemonState>): void;
  idle(): Promise<void>;
  flushSync(): void;
};

const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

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
    Object.keys(inflight).length === 0 && Object.keys(unwritten).length === 0
      ? state
      : { ...state, ...inflight, ...unwritten };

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
    if (!writer.dirty()) return;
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
