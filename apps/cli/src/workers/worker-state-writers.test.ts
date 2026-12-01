import { expect, test } from "bun:test";

test("supervisor, executor, and retry queue state each have one writer", async () => {
  const file = (path: string) =>
    Bun.file(new URL(path, import.meta.url)).text();
  const [bridge, executor, reducer, retryQueue] = await Promise.all([
    file("./bridge.ts"),
    file("../../../../packages/edge-supervisor/src/worker-pool.ts"),
    file("../../../../packages/edge-supervisor/src/worker-pool-state.ts"),
    file("../../../../platform/packages/cli-kit/src/retryQueue/retryQueue.ts"),
  ]);
  expect(bridge.match(/^  (?:pool|probe) = .*;/gm)).toEqual([
    "  pool = state;",
    "  probe = state;",
  ]);
  expect(
    bridge.match(
      /\b(?:pool|probe)\.(?:stage|epoch|host|incarnation|health|redaction)\s*=(?!=)/g,
    ),
  ).toBeNull();
  expect(
    executor.match(/^\s+state = .*;/gm)?.map((line) => line.trim()),
  ).toEqual(["state = next.state;"]);
  expect(
    executor.match(/\bstate\.(?:workers|queue|status|version)\s*=(?!=)/g),
  ).toBeNull();
  expect(reducer).toContain("export function transitionWorkerPool(");
  const queueMethods = retryQueue.slice(retryQueue.indexOf("  private load("));
  expect(
    queueMethods.match(
      /\bthis\.state\.(?:queue|activeKeys|activeOpIds)\.(?:set|add|delete|clear)\(/g,
    ),
  ).toBeNull();
  expect(
    queueMethods.match(
      /\bthis\.state\.(?:lastSuccessAt|rateLimitedUntil)\s*=(?!=)/g,
    ),
  ).toBeNull();
});
