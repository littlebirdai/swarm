import { expect, test } from "bun:test";
import expectations from "./expectations.json";
import { assignModelShards } from "./model-shards";

test("assigns each registered config once, regardless of input order", () => {
  const configs = Object.values(expectations).flatMap((model) =>
    Object.entries(model).map(([name, expected]) => ({ name, expected })),
  );
  const shards = assignModelShards(configs, 4);

  expect(
    shards
      .flat()
      .map(({ name }) => name)
      .sort(),
  ).toEqual(configs.map(({ name }) => name).sort());
  expect(assignModelShards(configs.toReversed(), 4)).toEqual(shards);
});

test("balances large searches and small configs that start TLC more than once", () => {
  const configs = [
    {
      name: "large",
      expected: { distinctStates: 180_000, violations: [] },
      cost: 4,
    },
    {
      name: "repeats",
      expected: { violations: ["Safety", "Ordering"] },
      cost: 3,
    },
    { name: "small-a", expected: { violations: [] }, cost: 1 },
    { name: "small-b", expected: { violations: [] }, cost: 1 },
    { name: "small-c", expected: { violations: [] }, cost: 1 },
  ];
  const shards = assignModelShards(configs, 2);

  expect(
    shards.map((shard) => shard.reduce((sum, config) => sum + config.cost, 0)),
  ).toEqual([5, 5]);
});

test("weights a search that checks temporal properties above a safety search of the same size", () => {
  const configs = [
    {
      name: "liveness",
      expected: {
        distinctStates: 180_000,
        violations: [],
        properties: ["Settles"],
      },
    },
    {
      name: "safety-a",
      expected: { distinctStates: 180_000, violations: [] },
    },
    {
      name: "safety-b",
      expected: { distinctStates: 180_000, violations: [] },
    },
  ];
  const shards = assignModelShards(configs, 2);

  expect(shards.map((shard) => shard.map(({ name }) => name))).toEqual([
    ["liveness"],
    ["safety-a", "safety-b"],
  ]);
});

test("counts one TLC run per expected violation when the last one stops the search", () => {
  const configs = [
    {
      name: "stops",
      expected: {
        distinctStates: 0,
        violations: ["A", "B"],
        stopAfterCounterexamples: true,
      },
    },
    { name: "holds-a", expected: { violations: [] } },
    { name: "holds-b", expected: { violations: [] } },
  ];

  expect(
    assignModelShards(configs, 2).map((shard) => shard.map(({ name }) => name)),
  ).toEqual([["stops"], ["holds-a", "holds-b"]]);
});

test("charges the first shard for the trace check it runs", () => {
  const configs = [
    { name: "a", expected: { violations: [] } },
    { name: "b", expected: { violations: [] } },
  ];

  expect(
    assignModelShards(configs, 2, [4]).map((shard) =>
      shard.map(({ name }) => name),
    ),
  ).toEqual([[], ["a", "b"]]);
});
