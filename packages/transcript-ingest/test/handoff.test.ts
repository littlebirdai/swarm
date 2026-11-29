import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  claudeTranscriptRetrySync,
  handleCursorDatabaseEvent,
  handleCursorTranscriptEvent,
  heartbeatTick,
  registerTranscriptDirWatcher,
  syncStaleCursorTranscript,
  transcriptEventHeld,
} from "../src/handoff";
import type {
  TranscriptInvalidator,
  TranscriptWatcherHandoffHost,
} from "../src/types";

function hostFixture(overrides: Partial<TranscriptWatcherHandoffHost> = {}) {
  const logs: string[] = [];
  const errors: unknown[] = [];
  const calls: string[] = [];
  let drained = 0;

  const host: TranscriptWatcherHandoffHost = {
    isAuthExpired: () => false,
    isSyncPaused: () => false,
    log: (message) => logs.push(message),
    logError: (message, error) => errors.push([message, error]),
    onWatcherEvent: () => calls.push("event"),
    retryOwners: {
      create: (syncs, key, source, pass) => {
        calls.push(`create:${source.client}:${key}`);
        const sync: TranscriptInvalidator = {
          invalidate: () => {
            calls.push(`invalidate:${key}`);
            void pass();
          },
          invalidateAndAwait: async () => {
            calls.push(`invalidate:${key}`);
            await pass();
          },
          stop: () => {
            calls.push(`stop:${key}`);
          },
        };
        syncs.set(key, sync);
        return sync;
      },
      drain: () => {
        drained++;
      },
      stop: () => {},
    },
    debounceMs: { debounceMs: 50 },
    opencodeDbPath: () => "/db/opencode.db",
    scopeRefusal: () => null,
    launchedTranscript: () => undefined,
    findWorkspacePathForCursorConversation: async () => "/workspace",
    cursorTranscriptSessionId: () => "cur-stale",
    resolveTranscriptProjectPath: (_filePath, dir) => dir,
    directoryExists: () => true,
    chooseSessionTranscript: () => ({ action: "sync", reason: "first copy" }),
    onWorkflowSnapshot: () => {},
    onLiveWorkflowFile: () => {},
    onLearnSessionFile: () => {},
    syncClaudeTranscript: async (_file, id) => {
      calls.push(`syncClaude:${id}`);
    },
    syncCursorTranscript: async (_file, id) => {
      calls.push(`syncCursor:${id}`);
    },
    syncCursorDatabase: async (_db, id) => {
      calls.push(`syncCursorDb:${id}`);
    },
    ...overrides,
  };

  return {
    host,
    logs,
    errors,
    calls,
    get drained() {
      return drained;
    },
  };
}

test("holds events on expired auth and paused sync", () => {
  const paused = hostFixture({ isSyncPaused: () => true });
  expect(transcriptEventHeld(paused.host, "Cursor session", "s1")).toBe(true);
  expect(paused.logs).toEqual(["Sync paused, skipping Cursor session: s1"]);

  const expired = hostFixture({ isAuthExpired: () => true });
  expect(transcriptEventHeld(expired.host, "Cursor session", "s1")).toBe(true);
  expect(expired.logs).toEqual([]);
});

test("routes claude, cursor transcript, cursor db, stale cursor, dir watcher, and heartbeat", async () => {
  const f = hostFixture();
  const syncs = new Map<string, TranscriptInvalidator>();
  claudeTranscriptRetrySync(
    f.host,
    syncs,
    "/tmp/c.jsonl",
    "c1",
    "/repo",
  ).invalidate();
  await handleCursorTranscriptEvent(
    f.host,
    { filePath: "/tmp/cur.txt", sessionId: "cur1" },
    syncs,
  );
  handleCursorDatabaseEvent(
    f.host,
    { dbPath: "/tmp/state.vscdb", sessionId: "cdb1", workspacePath: "/repo" },
    syncs,
  );
  await syncStaleCursorTranscript(f.host, "/tmp/cur-stale.txt");

  const watcher = new EventEmitter();
  const watchers = [] as Array<{
    on: any;
    start: () => void;
    stop: () => void;
  }>;
  registerTranscriptDirWatcher(
    f.host,
    Object.assign(watcher, { start: () => {}, stop: () => {} }),
    "OpenCode",
    async (ev) => {
      f.calls.push(`opencode:${ev.sessionId}`);
    },
    watchers,
  );
  watcher.emit("session", {
    filePath: "ses_1",
    sessionId: "ses_1",
    eventType: "add",
  });

  let beats = 0;
  heartbeatTick(f.host.retryOwners, async () => {
    beats++;
  });

  expect(f.drained).toBe(1);
  expect(beats).toBe(1);
  expect(f.calls).toContain("syncClaude:c1");
  expect(f.calls).toContain("syncCursor:cur1");
  expect(f.calls).toContain("syncCursorDb:cdb1");
  expect(f.calls).toContain("syncCursor:cur-stale");
  expect(f.calls).toContain("opencode:ses_1");
});
