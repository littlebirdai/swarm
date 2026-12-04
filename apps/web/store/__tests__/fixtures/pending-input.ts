import "../../../test-helpers/store-persistence";
import { expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import Dexie from "dexie";
import { indexedDB, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";

const dom = new JSDOM("<!doctype html>", { url: "http://pending-input.test" });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  localStorage: dom.window.localStorage,
  indexedDB,
  IDBKeyRange,
});
Dexie.dependencies.indexedDB = indexedDB;
Dexie.dependencies.IDBKeyRange = IDBKeyRange;
const { installSignedInPrincipal } = await import("./signedInPrincipal");
installSignedInPrincipal("test-owner");
const cache = await import("../../idb-cache");
const { useInboxStore } = await import("../../inboxStore");
const { hydrateMergeValue } = await import("../../inbox-hydration");
const { readWebPendingInput } =
  await import("../../persistence/sqlite/web-pending-input");
const { followerPersistencePatches } =
  await import("../../followerPersistence");
for (
  let i = 0;
  i < 1000 && !useInboxStore.getState().clientStateInitialized;
  i++
)
  await new Promise((resolve) => setTimeout(resolve, 1));
expect(useInboxStore.getState().clientStateInitialized).toBe(true);
const state = () => useInboxStore.getState() as any;
const owner = { _id: "test-owner" };
await cache.loadCache(["pendingMessages"]);
useInboxStore.setState({ currentUser: owner } as any);
const resetWindow = () => {
  useInboxStore.setState({
    currentUser: owner,
    pendingMessages: {},
    messages: {},
    sessions: {},
    conversations: {},
  } as any);
  state()._setIDBWrite((patches: any[], value: any) =>
    cache.writePatchesToIDB(followerPersistencePatches(patches), value),
  );
};
const load = () => cache.loadCache(["pendingMessages"], { currentUser: owner });

resetWindow();
state().addOptimisticMessage(
  "conversation",
  "first window\nexact input",
  undefined,
  "window-a",
);
expect(
  readWebPendingInput(owner._id).conversation?.map((message) => message._id),
).toEqual(["window-a"]);
const first = state().pendingMessages;
resetWindow();
state().addOptimisticMessage(
  "conversation",
  "second window",
  [{ storage_id: "image-1" }],
  "window-b",
);
expect(
  (await load())?.pendingMessages.conversation.map((m: any) => m._id),
).toEqual(["window-a", "window-b"]);

const cached = (await load())?.pendingMessages;
const merged = hydrateMergeValue(
  "pendingMessages",
  cached,
  state().pendingMessages,
).value as any;
expect(merged.conversation).toHaveLength(2);
useInboxStore.setState({ pendingMessages: merged } as any);
state().stampPendingDispatchContent(
  "conversation",
  "window-b",
  "second window\nexpanded context",
);
expect((await load())?.pendingMessages.conversation[1]._dispatchContent).toBe(
  "second window\nexpanded context",
);

state().setMessages("conversation", [
  {
    _id: "server-a",
    client_id: "window-a",
    role: "user",
    content: "first window\nexact input",
    timestamp: Date.now(),
  },
]);

useInboxStore.setState({ pendingMessages: first } as any);
state().markOptimisticAsQueued("conversation", "first window\nexact input");
expect(
  (await load())?.pendingMessages.conversation.map((m: any) => m._id),
).toEqual(["window-b"]);

resetWindow();
const originalPut = IDBObjectStore.prototype.put;
IDBObjectStore.prototype.put = function (
  ...args: Parameters<typeof originalPut>
) {
  if (this.name === "meta" && args[0]?.key?.startsWith("pendingInput:v1:"))
    throw new Error("injected IndexedDB failure");
  return originalPut.apply(this, args);
};
state().addOptimisticMessage(
  "interrupted",
  "must survive interrupted database save",
  undefined,
  "wal-recovery",
);
expect(readWebPendingInput(owner._id).interrupted?.[0]?._id).toBe(
  "wal-recovery",
);
useInboxStore.setState({ pendingMessages: {} } as any);
IDBObjectStore.prototype.put = originalPut;
expect((await load())?.pendingMessages.interrupted[0].content).toBe(
  "must survive interrupted database save",
);

const originalSetItem = dom.window.Storage.prototype.setItem;
dom.window.Storage.prototype.setItem = function (key: string, value: string) {
  if (key.startsWith("cast-pending-input:"))
    throw new Error("QuotaExceededError");
  return originalSetItem.call(this, key, value);
};
state().addOptimisticMessage(
  "quota",
  "do not clear this text",
  undefined,
  "quota-failed",
);
expect(state().pendingMessages.quota?.[0]).toMatchObject({
  content: "do not clear this text",
  saveFailed: true,
});
expect(readWebPendingInput(owner._id).quota).toBeUndefined();
dom.window.Storage.prototype.setItem = originalSetItem;

resetWindow();
state().setQueuedMessagesFor("queue", ["queued before leaving", "next"]);
const queuedOnDisk = await load();
expect(queuedOnDisk?.queuedMessages.queue).toEqual([
  "queued before leaving",
  "next",
]);
const queuedId = queuedOnDisk?.pendingMessages.queue[0]._clientId;
const sent = state().takeQueuedMessage("queue");
expect(sent.clientId).toBe(queuedId);
expect((await load())?.queuedMessages.queue).toEqual(["next"]);

const foreign = await cache.loadCache(["pendingMessages"], {
  currentUser: { _id: "different-owner" },
});
expect(foreign?.pendingMessages).toEqual({});

await cache.purgeLocalCache();
expect((await load())?.pendingMessages.interrupted[0].content).toBe(
  "must survive interrupted database save",
);
if (process.argv[2])
  writeFileSync(process.argv[2], "web storage assertions completed");
console.log(
  "follower save, reload, concurrent windows, exact echo, stale replay, quota and account isolation verified",
);
process.exit(0);
