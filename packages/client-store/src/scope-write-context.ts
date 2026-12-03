import type { Patch } from "mutative";

let committed: ReadonlySet<string> | undefined;

export function applyingScopeRows<T>(
  keys: ReadonlySet<string>,
  apply: () => T,
): T {
  const prior = committed;
  committed = keys;
  try {
    return apply();
  } finally {
    committed = prior;
  }
}

export function patchesOutsideScopeRows(patches: Patch[]): Patch[] {
  const active = committed;
  return active
    ? patches.filter((patch) => !active.has(String(patch.path[0])))
    : patches;
}
