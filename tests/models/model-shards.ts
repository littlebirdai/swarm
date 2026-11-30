type ConfigCost = {
  name: string;
  expected: { distinctStates?: number; violations: readonly string[] };
};

function modelCost({ expected }: ConfigCost) {
  const startupCost = 1 + expected.violations.length;
  const searchCost = (expected.distinctStates ?? 0) / 60_000;
  return startupCost + searchCost;
}

export function assignModelShards<T extends ConfigCost>(
  configs: readonly T[],
  count: number,
) {
  const shards = Array.from(
    { length: Math.min(count, configs.length) },
    () => ({
      configs: [] as T[],
      cost: 0,
    }),
  );
  const ordered = configs.toSorted(
    (a, b) => modelCost(b) - modelCost(a) || a.name.localeCompare(b.name, "en"),
  );
  for (const config of ordered) {
    const lightest = shards.reduce((a, b) => (a.cost <= b.cost ? a : b));
    lightest.configs.push(config);
    lightest.cost += modelCost(config);
  }
  return shards.map((shard) => shard.configs);
}
