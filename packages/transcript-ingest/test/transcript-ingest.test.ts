import { EventEmitter } from "node:events";
import { expect, test } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import { TranscriptIngest, SupervisorBus } from "../src/effect";
import { transcriptIngestServiceLayer } from "../src/service-layer";
import { withSharedBus } from "./with-shared-bus";
import {
  createTranscriptIngestService,
  replayTranscriptWrite,
  tryTranscriptUplink,
  type DirEventWatcherLike,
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
          invalidateAndAwait: async () => {
            const state = syncsByMap.get(key)!;
            state.invalidated++;
            await pass();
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
    debounceMs: {},
    opencodeDbPath: () => "/tmp/opencode.db",
    scopeRefusal: () => null,
    launchedTranscript: () => undefined,
    findWorkspacePathForCursorConversation: async () => "/repo",
    cursorTranscriptSessionId: (filePath) =>
      filePath.replace(/^.*\//, "").replace(/\.txt$/, ""),
    resolveTranscriptProjectPath: (_filePath, projectDir) => projectDir,
    directoryExists: () => true,
    chooseSessionTranscript: (incoming, current) => {
      if (!current) return { action: "sync", reason: "first copy" };
      if (!incoming.projectExists && current.projectExists) {
        return {
          action: "skip",
          reason: "stale copy",
          canonicalFilePath: current.filePath,
        };
      }
      return {
        action: "sync",
        reason: "promoted copy",
        supersededFilePath: current.filePath,
      };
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

it.effect("routes enqueue and drain commands across SupervisorBus", () =>
  Effect.gen(function* () {
    const ctx = createTestHost();
    const layer = transcriptIngestServiceLayer(
      { host: ctx.host },
      SupervisorBus.layer,
    );

    yield* Effect.gen(function* () {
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

test("Promise facade handles Claude canonical dedup, dir watchers, and replay fallback", async () => {
  let exists = true;
  const ctx = createTestHost({
    directoryExists: () => exists,
  });
  const service = await withSharedBus((bus) =>
    createTranscriptIngestService({ bus, host: ctx.host }),
  );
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
    emitter.emit("session", {
      filePath: "/codex/a.jsonl",
      sessionId: "cx-1",
      eventType: "add",
    });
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
    const layer = transcriptIngestServiceLayer(
      { host: ctx.host },
      SupervisorBus.layer,
    );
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

function cursorEnqueue(name: string) {
  return {
    source: "cursor" as const,
    client: "cursor",
    key: `/cursor/${name}.txt`,
    session_id: `cur-${name}`,
    file_path: `/cursor/${name}.txt`,
  };
}

test("a hung Cursor workspace lookup does not stall stop or later bus commands", async () => {
  const ctx = createTestHost({
    findWorkspacePathForCursorConversation: () => new Promise(() => {}),
  });
  const service = await withSharedBus((bus) =>
    createTranscriptIngestService({
      bus,
      host: ctx.host,
      cursorEventLimits: { maxConcurrent: 1 },
    }),
  );
  try {
    service.scheduleClaudeTranscript("/repo/stop.jsonl", "ses-stop", "/repo");
    for (const name of ["a", "b"]) await service.enqueue(cursorEnqueue(name));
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
        ctx.claudePasses.some((pass) => pass.filePath === "/repo/after.jsonl"),
      "stop and the later enqueue to run",
    );
  } finally {
    await service.dispose();
  }
});

test("a Cursor burst larger than the pool processes every file once", async () => {
  const lookups: string[] = [];
  const ctx = createTestHost({
    findWorkspacePathForCursorConversation: async (sessionId) => {
      lookups.push(sessionId);
      await new Promise((resolve) => setTimeout(resolve, 2));
      return "/repo";
    },
  });
  const service = await withSharedBus((bus) =>
    createTranscriptIngestService({
      bus,
      host: ctx.host,
      cursorEventLimits: { maxConcurrent: 2 },
    }),
  );
  const names = Array.from({ length: 12 }, (_, index) => `f${index}`);
  try {
    for (const name of names) await service.enqueue(cursorEnqueue(name));
    for (const name of names.slice(6))
      await service.enqueue(cursorEnqueue(name));
    await waitFor(
      () => ctx.cursorPasses.length >= names.length,
      "every Cursor file to sync",
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ctx.cursorPasses.map((pass) => pass.filePath).sort()).toEqual(
      names.map((name) => `/cursor/${name}.txt`).sort(),
    );
    expect(lookups.sort()).toEqual(names.map((name) => `cur-${name}`).sort());
    expect(ctx.logs.filter((line) => line.includes("dropped"))).toEqual([]);
  } finally {
    await service.dispose();
  }
});

test("a Cursor event that times out runs again when a slot frees", async () => {
  let calls = 0;
  const ctx = createTestHost({
    findWorkspacePathForCursorConversation: () => {
      calls++;
      return calls === 1 ? new Promise(() => {}) : Promise.resolve("/repo");
    },
  });
  const service = await withSharedBus((bus) =>
    createTranscriptIngestService({
      bus,
      host: ctx.host,
      cursorEventLimits: { maxConcurrent: 1, handlerTimeoutMs: 20 },
    }),
  );
  try {
    await service.enqueue(cursorEnqueue("slow"));
    await waitFor(
      () => ctx.cursorPasses.length === 1,
      "the timed-out Cursor event to run again",
    );
    expect(ctx.cursorPasses[0]?.filePath).toBe("/cursor/slow.txt");
    expect(calls).toBe(2);
  } finally {
    await service.dispose();
  }
});
