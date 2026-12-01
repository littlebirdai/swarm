import { mapStorage } from "../../__tests__/fixtures/fakeAuthToken";
import { expect, test } from "bun:test";
import {
  findPendingArchives,
  stripPendingArchives,
} from "./doc-detail-archives";
import {
  WEB_COLLECTION_ID_KINDS,
  WEB_COLLECTION_KEYS,
} from "../../clientSyncRegistry";
import {
  createFakeJournal,
  createTestAuth,
  patch,
} from "./__tests__/worker-testkit";
import { createMemoryCacheFallback } from "./memory-fallback";
import { buildFlushPayload } from "./patch-payload";
import { isProtectedRow } from "./protected-rows";
import { prepareProtectedReset } from "./reset-capture";
import {
  writeWebPendingInput,
  readWebPendingInput,
  sweepWebPendingInput,
} from "./web-pending-input";
import { createWriteBuffer, stagePatches } from "./write-buffer";

const empty = new Set<string>();
const convexId = "c".repeat(32);

test("a memory transcript deletion cannot touch another account's cache", async () => {
  const auth = createTestAuth("userA");
  const memory = createMemoryCacheFallback(auth);
  const message = { _id: "message", timestamp: Date.now() };
  memory.writeConversationMessages("conversation", [message], {});
  memory.writeConversationUserMessages("conversation", [message]);

  auth.setPrincipal("userB");
  await memory.deleteConversationMessages(["conversation"]);
  auth.setPrincipal("userA");
  expect(await memory.loadConversationMessages("conversation")).toMatchObject({
    messages: [message],
    userMessages: [message],
  });

  await memory.deleteConversationMessages(["conversation"]);
  expect(await memory.loadConversationMessages("conversation")).toBeNull();
});

test("the registry ID census covers every SQLite collection and the audited synthetic keys", () => {
  expect([...WEB_COLLECTION_ID_KINDS.keys()].sort()).toEqual(
    [...WEB_COLLECTION_KEYS].sort(),
  );
  const synthetic = [...WEB_COLLECTION_ID_KINDS]
    .filter(([, kind]) => kind === "synthetic")
    .map(([key]) => key)
    .sort();
  expect(synthetic).toEqual([
    "anchorSpaces",
    "artifacts",
    "changeLive",
    "changeStorySessions",
    "changeWorks",
    "chatSlackPeople",
    "dataResults",
    "decisionThreads",
    "deployReach",
    "deployTargets",
    "envStandings",
    "flowMaps",
    "lineReviews",
    "lineStages",
    "lineTimeline",
    "liveElements",
    "meetingBotSettings",
    "mySends",
    "opsReplayTallies",
    "opsWatchSeries",
    "orgLogRows",
    "pageEmbeds",
    "pageThreads",
    "projectOutputs",
    "removedRows",
    "repoBrowse",
    "repoBrowseAccess",
    "secretHistory",
    "settingsData",
    "shipTargets",
    "teamPrompts",
    "threadInbox",
  ]);
});

test("row protection distinguishes synthetic IDs, unsent rows and removals", () => {
  expect(isProtectedRow("tasks", "draft", {}, empty)).toBe(true);
  expect(isProtectedRow("tasks", convexId, {}, empty)).toBe(false);
  expect(isProtectedRow("shipTargets", "team:branch", {}, empty)).toBe(false);
  expect(
    isProtectedRow(
      "shipTargets",
      "team:branch",
      {},
      new Set(["shipTargets:team:branch"]),
    ),
  ).toBe(true);
  expect(
    isProtectedRow(
      "pageThreads",
      "page:thread",
      { comments: [{ _id: "local" }] },
      empty,
    ),
  ).toBe(true);
  expect(
    isProtectedRow("removedRows", "draft", {}, new Set(["removedRows:draft"])),
  ).toBe(false);
});

test("reset capture retains a protected buffered row and a journal-named synthetic row", async () => {
  const journal = createFakeJournal();
  await journal.enqueueDispatch({
    id: "outbox",
    accountId: "A",
    action: "ship",
    ts: 1,
    args: [],
    patches: [{ op: "add", path: ["shipTargets", "team:branch"] }],
    result: null,
  });
  const buffer = createWriteBuffer();
  const batch = buffer.ensure("A");
  stagePatches(
    batch,
    [patch("tasks", "draft"), patch("tasks", convexId)],
    {
      tasks: { draft: { _id: "draft" }, [convexId]: { _id: convexId } },
    },
    [],
  );
  const reset = await prepareProtectedReset(
    "A",
    new Map([
      [
        "shipTargets",
        new Map([
          ["team:branch", { _id: "team:branch" }],
          ["team:pending", { _id: "team:pending" }],
        ]),
      ],
    ]),
    [batch],
    {
      ...journal,
      retryProtectedKeys: () => ["shipTargets:team:pending"],
    },
  );
  expect(reset.capture.map(({ collection, id }) => [collection, id])).toEqual([
    ["shipTargets", "team:branch"],
    ["shipTargets", "team:pending"],
    ["tasks", "draft"],
  ]);
  expect(reset.protectedRows).toEqual([
    { collection: "shipTargets", id: "team:pending" },
    { collection: "shipTargets", id: "team:branch" },
  ]);
});

test("the window payload and memory map strip scope cursors from shared syncMeta", async () => {
  const auth = { current: () => "A", resolve: async () => "A", epoch: () => 0 };
  const memory = createMemoryCacheFallback(auth);
  const batch = createWriteBuffer().ensure("A");
  stagePatches(
    batch,
    [patch("syncMeta")],
    { syncMeta: { cursor: 1, "synclog:v1:team:t": 2 } },
    [],
  );
  memory.replayBatch(batch);
  expect(await memory.loadCache(["syncMeta"])).toEqual({
    syncMeta: { cursor: 1 },
  });
  const flush = buildFlushPayload({
    batch,
    knownIds: new Map(),
    writeSyncMeta: true,
    authEpoch: 0,
  });
  expect(JSON.stringify(flush?.payload)).not.toContain("synclog:v1:");
  expect(JSON.stringify(flush?.payload)).toContain("cursor");
});

test("memory replay keeps evicted rows and applies writes while hydrating", async () => {
  let principal = "A";
  const memory = createMemoryCacheFallback({
    current: () => principal,
    resolve: async () => principal,
    epoch: () => 0,
  });
  const now = Date.now();
  const old = { _id: "old", updated_at: now };
  const draft = { _id: "draft", updated_at: now };
  memory.writePatches([patch("sessions", "old")], { sessions: { old } });
  memory.setHydrating(true);
  const batch = createWriteBuffer().ensure("A");
  stagePatches(batch, [patch("sessions")], { sessions: { draft } }, [
    { key: "sessions", id: "old" },
  ]);
  memory.replayBatch(batch);
  expect(await memory.loadCache(["sessions"])).toEqual({
    sessions: { draft, old },
  });
  principal = "B";
  expect(await memory.loadCache(["sessions"])).toBeNull();
  principal = "A";
  expect(await memory.loadCache(["sessions"])).toBeNull();
});

test("web pending messages merge by owner and id and retire their storage key", () => {
  const byKey = new Map<string, string>();
  const storage = () => ({
    get length() {
      return byKey.size;
    },
    key(i: number) {
      return [...byKey.keys()][i] ?? null;
    },
    getItem(key: string) {
      return byKey.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      byKey.set(key, value);
    },
    removeItem(key: string) {
      byKey.delete(key);
    },
    clear() {
      byKey.clear();
    },
  });
  const msg = {
    _id: "m",
    content: "draft",
    timestamp: Date.now(),
    _isPending: true,
  };
  const first = { conv: [msg] };
  const next = { conv: [{ ...msg, content: "latest" }] };
  expect(writeWebPendingInput({}, first, "A", storage)).toEqual([]);
  expect(writeWebPendingInput(first, next, "A", storage)).toEqual([]);
  expect(writeWebPendingInput({}, first, "B", storage)).toEqual([]);
  expect(readWebPendingInput("A", storage)).toEqual(next);
  expect(readWebPendingInput("B", storage)).toEqual(first);
  sweepWebPendingInput(() => ({ principal: "A", state: "named" }), storage);
  expect(readWebPendingInput("B", storage)).toEqual({});
  writeWebPendingInput(next, {}, "A", storage);
  expect(byKey.size).toBe(0);
  expect(
    writeWebPendingInput({}, first, "A", () => {
      throw new Error("unavailable");
    }),
  ).toEqual(["m"]);
});

test("a durable token adoption during a memory read does not drop the result", async () => {
  let local: string | null = "A";
  let authEpoch = 0;
  const memory = createMemoryCacheFallback({
    current: () => local,
    epoch: () => authEpoch,
    async resolve() {
      if (local === null) {
        local = "A";
        authEpoch++;
      }
      return local;
    },
  });
  const doc = { _id: "doc", workspace: "user:A" };
  memory.writePatches([patch("docDetails", doc._id)], { docDetails: { doc } });
  memory.writeConversationMessages("conv", [{ _id: "m", timestamp: 1 }], {});
  local = null;
  expect(await memory.readCachedDocDetails?.()).toEqual([
    { _id: "doc", workspace: "user:A", cachedAt: null },
  ]);
  local = null;
  expect(await memory.loadConversationMessages("conv")).toMatchObject({
    messages: [{ _id: "m" }],
  });
  local = null;
  expect(await memory.loadCache(["docDetails"])).toEqual({
    docDetails: { doc },
  });
});

test("a pending archive hides details until a later restore and remembers their workspace", async () => {
  const loadOutbox = async () => [
    {
      id: "0",
      action: "restoreArchivedDoc",
      args: ["restored"],
      accountId: "A",
      ts: 2,
    },
    {
      id: "1",
      action: "archiveDoc",
      args: ["restored"],
      accountId: "A",
      ts: 1,
    },
    {
      id: "2",
      action: "archiveDoc",
      args: ["archived"],
      accountId: "A",
      ts: 1,
    },
    {
      id: "3",
      action: "restoreArchivedDoc",
      args: ["archived"],
      accountId: "B",
      ts: 3,
    },
  ];
  const pending = await findPendingArchives({ loadOutbox }, "A");
  const workspaces = new Map<string, string | undefined>();
  const restored = { _id: "restored", workspace: "team:t" };
  const archived = { _id: "archived", workspace: "user:A" };
  const result = stripPendingArchives(
    { docDetails: { restored, archived } },
    pending,
    workspaces,
  );
  expect(result).toEqual({ docDetails: { restored } });
  expect([...workspaces]).toEqual([["archived", "user:A"]]);
});

test("a changed account epoch retires a taken batch even when the principal stays the same", () => {
  const buffer = createWriteBuffer();
  const first = {
    principal: "A",
    schemaVersion: 116,
    accountEpoch: 1,
    generation: 1,
    copyLineage: 1,
    updatedAt: 1,
  };
  buffer.followEpoch(first);
  buffer.ensure("A");
  const taken = buffer.take()!;
  buffer.followEpoch({ ...first, generation: 2 });
  expect(buffer.holds(taken)).toBe(true);
  buffer.followEpoch({ ...first, accountEpoch: 2 });
  expect(buffer.holds(taken)).toBe(false);
  buffer.requeue(taken);
  expect(buffer.current("A")).toBeNull();
});

test("reading web pending input deletes retired v2 records for that account", () => {
  const target = mapStorage();
  const retired = "cast-pending-input:v2:A:retired";
  const sibling = "cast-pending-input:v2:B:retired";
  const tombstone = JSON.stringify({ id: "retired", removed: true });
  target.setItem(retired, tombstone);
  target.setItem(sibling, tombstone);
  expect(readWebPendingInput("A", () => target)).toEqual({});
  expect(target.getItem(retired)).toBeNull();
  expect(target.getItem(sibling)).toBe(tombstone);
});
