import { expect, spyOn, test } from "bun:test";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { installSignedInPrincipal } from "./fixtures/signedInPrincipal";
import { authPrincipal } from "../../lib/authPrincipal";
import { cacheStorage } from "../idb-cache";
import { db, _reopenForTests } from "../persistence/db";
import { getSqliteJournal } from "../persistence/sqlite/storage";
import { replicationPersistence } from "../storage-transport";
import { withReplicatedApply } from "../followerPersistence";

test("follower writes rows named only by the durable journal or its retry queue", async () => {
  installSignedInPrincipal("userA");
  authPrincipal.check();
  await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
  const journal = getSqliteJournal();
  const collection = "shipTargets";
  const ids = [
    "repo:durable-outbox",
    "repo:durable-lock",
    "repo:queued",
    "repo:foreign",
    "repo:settled",
  ];
  const [outbox, lock, queued, foreign] = ids;
  await db.meta.put({
    key: "cacheOwner",
    value: { principal: "userA", accountEpoch: 1 },
  });
  await db.dispatchOutbox.put({
    id: "durable",
    action: "startShip",
    args: [],
    ts: 1,
    accountId: "userA",
    patches: [{ op: "add", path: [collection, outbox] }],
  });
  await db.pendingEntries.bulkPut([
    {
      key: `${collection}:${lock}:status`,
      value: { type: "field" },
      accountId: "userA",
    },
    {
      key: `${collection}:${foreign}`,
      value: { type: "include" },
      accountId: "userB",
    },
  ]);
  const refuse = () => {
    throw new DOMException("Full", "QuotaExceededError");
  };
  db.dispatchOutbox.hook("creating").subscribe(refuse);
  const writes = spyOn(cacheStorage, "writePatches").mockImplementation(
    () => {},
  );
  const state = {
    currentUser: { _id: "userA" },
    shipTargets: Object.fromEntries(ids.map((id) => [id, { _id: id }])),
    pending: {},
  };
  const persistence = replicationPersistence(() => state);
  try {
    expect(
      await journal.enqueueDispatch({
        id: "queued",
        action: "startShip",
        args: [],
        ts: 2,
        accountId: "userA",
        pendingKeys: [`${collection}:${queued}`],
      }),
    ).toEqual({ persisted: false });
    const patch = {
      op: "replace" as const,
      path: [collection],
      value: state.shipTargets,
    };
    await withReplicatedApply(() => persistence.followerWrite([patch], state));
    expect(writes).not.toHaveBeenCalled();
    await persistence.followerWrite([patch], state);
    expect(
      writes.mock.calls.flatMap(([patches]) =>
        patches.map(({ path }) => path[1]),
      ),
    ).toEqual([outbox, lock, queued]);
  } finally {
    writes.mockRestore();
    db.dispatchOutbox.hook("creating").unsubscribe(refuse);
    journal.setRetryEligible?.(true);
    await journal.retryWrites?.();
    db.close();
  }
});
