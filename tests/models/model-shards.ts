type ConfigCost = {
  name: string;
  expected: {
    distinctStates?: number;
    violations: readonly string[];
    properties?: readonly string[];
    stopAfterCounterexamples?: boolean;
  };
};

export const TRACE_CHECK_COST = 4;

function modelCost({ expected }: ConfigCost) {
  const lastViolation = expected.violations.at(-1);
  const lastIsProperty =
    lastViolation !== undefined &&
    (expected.properties?.includes(lastViolation) ?? false);
  const stopsOnLastViolation =
    expected.violations.length > 0 &&
    (expected.stopAfterCounterexamples === true || lastIsProperty);
  const startupCost = stopsOnLastViolation
    ? expected.violations.length
    : 1 + expected.violations.length;
  const propertyCount = expected.properties?.length ?? 0;
  const checksTemporal =
    propertyCount > 0 &&
    (expected.stopAfterCounterexamples !== true || lastIsProperty);
  const temporalFactor = checksTemporal ? 1 + 6 * propertyCount : 1;
  const searchCost = ((expected.distinctStates ?? 0) / 60_000) * temporalFactor;
  return startupCost + searchCost;
}

export function assignModelShards<T extends ConfigCost>(
  configs: readonly T[],
  count: number,
  initialCosts: readonly number[] = [],
) {
  const shards = Array.from(
    { length: Math.min(count, configs.length) },
    (_, index) => ({
      configs: [] as T[],
      cost: initialCosts[index] ?? 0,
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
