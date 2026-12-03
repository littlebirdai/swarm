import { describe, expect, test } from "bun:test";
import { deleteInBatches } from "../src/retention";

describe("deleteInBatches", () => {
  test("deletes in fixed batches", async () => {
    const calls: string[][] = [];
    await deleteInBatches(
      { bulkDelete: async (ids) => void calls.push(ids) },
      ["a", "b", "c", "d", "e"],
      2,
    );
    expect(calls).toEqual([["a", "b"], ["c", "d"], ["e"]]);
  });

  test("stops at the first failure without throwing", async () => {
    const calls: string[][] = [];
    await deleteInBatches(
      {
        bulkDelete: async (ids) => {
          calls.push(ids);
          throw new Error("busy");
        },
      },
      ["a", "b", "c"],
      1,
    );
    expect(calls).toEqual([["a"]]);
  });
});
