import { describe, expect, test } from "bun:test";
import type { ActionFieldLock, OutboxEntry } from "@platform/engine";
import { outboxActionRowKeys } from "../src/outbox-action-rows";
import { decodeOutboxRow, encodeOutboxRow } from "../src/outbox-row";
import {
  findArchiveRestores,
  findPendingArchives,
  stripPendingArchives,
} from "../src/sqlite/doc-detail-archives";

const lock: ActionFieldLock = {
  key: "tasks:t1:title",
  storeKey: "tasks",
  recordId: "t1",
  field: "title",
  ts: 5,
  value: "B",
  prior: "A",
  hadPrior: true,
};

const entry = (
  action: string,
  args: unknown[],
  extra: Partial<OutboxEntry> = {},
): OutboxEntry => ({
  id: action + args[0],
  action,
  args,
  patches: [],
  result: undefined,
  ts: 1,
  ...extra,
});

describe("outbox rows", () => {
  test("packs field locks and restores the same entry", () => {
    const original = entry("updateTask", ["t1", { title: "B" }], {
      locks: [lock],
    });
    const encoded = encodeOutboxRow(original);
    expect(Array.isArray(encoded.locks?.[0])).toBe(true);
    expect(decodeOutboxRow(encoded)).toEqual({
      ...original,
      locks: [{ ...lock, lock: undefined, rowKey: undefined }],
    });
  });

  test("decodes a row written before locks were packed", () => {
    const row = entry("updateTask", ["t1"], { locks: [lock] });
    expect(decodeOutboxRow(row)).toEqual(row);
  });

  test("names the rows an action writes", () => {
    expect(outboxActionRowKeys(entry("updateDoc", ["d1"]))).toEqual([
      "docs:d1",
      "docDetails:d1",
    ]);
    expect(
      outboxActionRowKeys(entry("createTask", [{ client_key: "k" }])),
    ).toEqual(["tasks:k"]);
    expect(outboxActionRowKeys(entry("other", ["x"]))).toEqual([]);
  });
});

describe("doc detail archives", () => {
  const outbox = (entries: OutboxEntry[]) => ({
    loadOutbox: async () => entries,
  });

  test("an archive stays pending until a later restore", async () => {
    const archives = await findPendingArchives(
      outbox([
        entry("archiveDoc", ["d1"], { ts: 1, accountId: "u" }),
        entry("archiveDoc", ["d2"], { ts: 2, accountId: "u" }),
        entry("restoreArchivedDoc", ["d2"], { ts: 3, accountId: "u" }),
        entry("archiveDoc", ["d3"], { ts: 4, accountId: "other" }),
      ]),
      "u",
    );
    expect([...archives]).toEqual(["d1"]);
  });

  test("finds restores dispatched after an archive", async () => {
    const restores = await findArchiveRestores(
      outbox([
        entry("restoreArchivedDoc", ["d1"], { ts: 5 }),
        entry("restoreArchivedDoc", ["d2"], { ts: 1 }),
      ]),
      { accountId: "u", dispatchedAt: 3 },
    );
    expect([...restores]).toEqual(["d1"]);
  });

  test("a failed outbox read finds nothing", async () => {
    const failing = {
      loadOutbox: async (): Promise<OutboxEntry[]> => {
        throw new Error("closed");
      },
    };
    expect((await findPendingArchives(failing, "u")).size).toBe(0);
  });

  test("strips archived doc details and remembers their workspace", () => {
    const workspaces = new Map<string, string | undefined>();
    const result = stripPendingArchives(
      { docDetails: { d1: { workspace: "team:1" }, d2: {} }, tasks: {} },
      new Set(["d1"]),
      workspaces,
    );
    expect(result).toEqual({ docDetails: { d2: {} }, tasks: {} });
    expect(workspaces.get("d1")).toBe("team:1");
  });
});
