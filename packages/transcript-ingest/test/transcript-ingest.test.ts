import { EventEmitter } from "node:events";
import { expect, test } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import type { TranscriptAppendWrite } from "@codecast/edge-contract";
import * as Effect from "effect/Effect";
import { TranscriptIngest, SupervisorBus } from "../src/effect";
import { transcriptIngestServiceLayer } from "../src/service-layer";
import {
  createTranscriptIngestService,
  replayTranscriptWrite,
  tryTranscriptUplink,
  type DirEventWatcherLike,
  type SyncTranscriptUplink,
  type TranscriptWatcherHandoffHost,
} from "../src/index";

function createTestHost(overrides: Partial<TranscriptWatcherHandoffHost> = {}) {
  const logs: string[] = [];
  const errors: Array<{ message: string; error: unknown }> = [];
  const claudePasses: Array<{
    filePath: string;
    sessionId: string;
    projectPath: string;
  }> = [];
  const cursorPasses: Array<{ filePath: string; sessionId: string }> = [];
  const cursorDbPasses: Array<{
    dbPath: string;
    sessionId: string;
    workspacePath: string;
  }> = [];
  const learned: Array<{ sessionId: string; filePath: string }> = [];
  let drains = 0;
  let stopped = 0;

  const syncsByMap = new Map<
    string,
    { invalidated: number; stopped: boolean }
  >();

  const host: TranscriptWatcherHandoffHost = {
    isAuthExpired: () => false,
    isSyncPaused: () => false,
    log: (message) => logs.push(message),
    logError: (message, error) => errors.push({ message, error }),
    onWatcherEvent: () => {},
    retryOwners: {
      create: (syncs, key, _source, pass) => {
        const entry = {
          invalidate: () => {
            const state = syncsByMap.get(key)!;
            state.invalidated++;
            void pass();
          },
          stop: () => {
            const state = syncsByMap.get(key)!;
            state.stopped = true;
          },
        };
        syncsByMap.set(key, { invalidated: 0, stopped: false });
        syncs.set(key, entry);
        return entry;
      },
      drain: () => {
        drains++;
      },
      stop: () => {
        stopped++;
      },
    },
    debounceMs: 0,
    opencodeDbPath: () => "/tmp/opencode.db",
    scopeRefusal: () => null,
    launchedTranscript: () => undefined,
    findWorkspacePathForCursorConversation: async () => "/repo",
    cursorTranscriptSessionId: (filePath) =>
      filePath.replace(/^.*\//, "").replace(/\.txt$/, ""),
    resolveTranscriptProjectPath: (_filePath, projectDir) => projectDir,
    directoryExists: () => true,
    chooseSessionTranscript: (incoming, current) => {
      if (!current) return { action: "accept" };
      if (!incoming.projectExists && current.projectExists) {
        return { action: "skip", reason: "stale copy" };
      }
      return { action: "accept", supersededFilePath: current.filePath };
    },
    onWorkflowSnapshot: () => {},
    onLiveWorkflowFile: () => {},
    onLearnSessionFile: (sessionId, filePath) => {
      learned.push({ sessionId, filePath });
    },
    syncClaudeTranscript: async (filePath, sessionId, projectPath) => {
      claudePasses.push({ filePath, sessionId, projectPath });
    },
    syncCursorTranscript: async (filePath, sessionId) => {
      cursorPasses.push({ filePath, sessionId });
    },
    syncCursorDatabase: async (dbPath, sessionId, workspacePath) => {
      cursorDbPasses.push({ dbPath, sessionId, workspacePath });
    },
    ...overrides,
  };

  return {
    host,
    logs,
    errors,
    claudePasses,
    cursorPasses,
    cursorDbPasses,
    learned,
    get drains() {
      return drains;
    },
    get stopped() {
      return stopped;
    },
    syncState: (key: string) => syncsByMap.get(key),
  };
}

it.effect(
  "routes transcript writes and drain commands across SupervisorBus",
  () =>
    Effect.gen(function* () {
      const writes: TranscriptAppendWrite[] = [];
      const waited: string[] = [];
      const ctx = createTestHost();
      const layer = transcriptIngestServiceLayer({
        host: ctx.host,
        uplink: {
          submit: async (write) => {
            writes.push(write);
            return {
              status: "applied",
              inserted: write.messages.length,
              ids: write.messages.map((_, i) => `msg-${i}`),
            };
          },
          waitForReplay: async (conversationId) => {
            waited.push(conversationId);
          },
        },
      });

      yield* Effect.gen(function* () {
        const ingest = yield* TranscriptIngest;
        const result = yield* ingest.submitWrite({
          conversation_id: "conv-1",
          messages: [
            { role: "user", message_uuid: "uuid-1", content: "hello" },
          ],
        });
        expect(result).toEqual({
          status: "applied",
          inserted: 1,
          ids: ["msg-0"],
        });
        expect(writes).toHaveLength(1);

        yield* ingest.waitForReplay("conv-1");
        expect(waited).toEqual(["conv-1"]);

        const bus = yield* SupervisorBus;
        yield* bus.publish({
          kind: "ingest.transcript.enqueue",
          source: "claude",
          client: "claude",
          key: "/repo/a.jsonl",
          session_id: "ses-1",
          file_path: "/repo/a.jsonl",
          project_path: "/repo",
        });
        yield* bus.publish({ kind: "ingest.transcript.drain" });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(ctx.claudePasses).toEqual([
          {
            filePath: "/repo/a.jsonl",
            sessionId: "ses-1",
            projectPath: "/repo",
          },
        ]);
        expect(ctx.drains).toBe(1);
      }).pipe(Effect.provide(layer));
    }),
);

test("Promise facade detaches SyncTranscriptUplink when bridge reports startupReadFailure", async () => {
  const startupError = Object.assign(new Error("spool unreadable"), {
    startupReadFailure: true as const,
    spoolPath: "/tmp/bad-spool.json",
  });
  let currentUplink: SyncTranscriptUplink | undefined;
  const reported: Error[] = [];
  let submitCalls = 0;

  const facade = await createTranscriptIngestService({
    uplink: {
      start: async () => {
        throw startupError;
      },
      submit: async () => {
        submitCalls++;
        return { status: "applied", inserted: 1, ids: ["id-1"] };
      },
      waitForReplay: async () => {},
    },
  });

  try {
    await facade.attachBusUplink(
      {
        setTranscriptUplink: (uplink, expected) => {
          if (!expected || currentUplink === expected) {
            currentUplink = uplink;
          }
        },
      },
      (error) => {
        reported.push(error);
      },
    );

    const bound = currentUplink!;
    expect(bound).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(currentUplink).toBeUndefined();
    expect(reported).toHaveLength(1);
    expect(reported[0]?.message).toContain(
      "spool unreadable. Transcript writes fell back to legacy. Spool left for inspection at /tmp/bad-spool.json",
    );
    expect(await bound.submit({ conversation_id: "c1", messages: [] })).toEqual(
      {
        status: "legacy",
      },
    );
    expect(submitCalls).toBe(0);
  } finally {
    await facade.dispose();
  }
});

test("Promise facade handles Claude canonical dedup, dir watchers, and replay fallback", async () => {
  let exists = true;
  const ctx = createTestHost({
    directoryExists: () => exists,
  });
  const service = await createTranscriptIngestService({ host: ctx.host });
  try {
    service.handleClaudeSessionEvent({
      sessionId: "ses-dedup",
      filePath: "/real/ses-dedup.jsonl",
      projectPath: "/real",
    });
    expect(ctx.claudePasses).toHaveLength(1);

    exists = false;
    service.handleClaudeSessionEvent({
      sessionId: "ses-dedup",
      filePath: "/stale/ses-dedup.jsonl",
      projectPath: "/stale",
    });
    expect(ctx.claudePasses).toHaveLength(1);

    const emitter = new EventEmitter();
    const watcher: DirEventWatcherLike = {
      on: (event, listener) => emitter.on(event, listener),
      start: () => emitter.emit("ready"),
      stop: () => {},
    };
    const watchers: DirEventWatcherLike[] = [];
    const seen: string[] = [];
    service.registerDirWatcher(
      watcher,
      "Codex",
      async (ev) => {
        seen.push(ev.sessionId);
      },
      watchers,
    );
    emitter.emit("session", { filePath: "/codex/a.jsonl", sessionId: "cx-1" });
    expect(seen).toEqual(["cx-1"]);
    expect(ctx.logs).toContain("Codex watcher ready");
  } finally {
    await service.dispose();
  }

  const submitted: unknown[] = [];
  const applied = await tryTranscriptUplink(
    {
      submit: async (write) => {
        submitted.push(write);
        return { status: "applied", inserted: 1, ids: ["m1"] };
      },
      waitForReplay: async () => {},
    },
    "conv-1",
    [{ message_uuid: "u1", delivery_ids: ["d1"] }],
    false,
  );
  expect(applied).toEqual({ status: "applied", inserted: 1, ids: ["m1"] });
  expect(submitted).toEqual([
    {
      conversation_id: "conv-1",
      messages: [{ message_uuid: "u1" }],
    },
  ]);

  const refused = await replayTranscriptWrite(
    {
      conversation_id: "conv-1",
      messages: [{ message_uuid: "u1", role: "user", content: "hi" }],
    },
    async () => {
      throw new Error("Conversation not found");
    },
  );
  expect(refused).toEqual({ status: "refused" });
});

it.effect("suspends enqueue handling until drain/stop fibers clean up", () =>
  Effect.gen(function* () {
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const ctx = createTestHost({
      syncClaudeTranscript: async () => {
        resolveDone();
      },
    });
    const layer = transcriptIngestServiceLayer({ host: ctx.host });
    yield* Effect.gen(function* () {
      const ingest = yield* TranscriptIngest;
      yield* ingest.enqueue({
        source: "hook",
        client: "claude",
        key: "/tmp/h.jsonl",
        session_id: "hook-1",
        file_path: "/tmp/h.jsonl",
        project_path: "/repo",
      });
      yield* Effect.tryPromise({
        try: () => donePromise,
        catch: () => undefined,
      });
    }).pipe(Effect.provide(layer));
  }),
);

async function waitFor(check: () => boolean, what: string, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("a hung Cursor workspace lookup does not stall stop or later bus commands", async () => {
  const ctx = createTestHost({
    findWorkspacePathForCursorConversation: () => new Promise(() => {}),
  });
  const service = await createTranscriptIngestService({
    host: ctx.host,
    commandLimits: { maxConcurrent: 1 },
  });
  try {
    service.scheduleClaudeTranscript("/repo/stop.jsonl", "ses-stop", "/repo");
    for (const name of ["a", "b"]) {
      await service.enqueue({
        source: "cursor",
        client: "cursor",
        key: `/cursor/${name}.txt`,
        session_id: `cur-${name}`,
        file_path: `/cursor/${name}.txt`,
      });
    }
    await service.stop("/repo/stop.jsonl");
    await service.enqueue({
      source: "claude",
      client: "claude",
      key: "/repo/after.jsonl",
      session_id: "ses-after",
      file_path: "/repo/after.jsonl",
      project_path: "/repo",
    });
    await waitFor(
      () =>
        ctx.syncState("/repo/stop.jsonl")?.stopped === true &&
        ctx.claudePasses.some(
          (pass) => pass.filePath === "/repo/after.jsonl",
        ) &&
        ctx.logs.includes(
          "Transcript ingest busy; skipped Cursor event /cursor/b.txt",
        ),
      "stop, the later enqueue and the busy refusal to run",
    );
  } finally {
    await service.dispose();
  }
});
