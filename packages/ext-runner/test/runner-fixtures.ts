import * as Effect from "effect/Effect";
import {
  ExtRunner,
  type RunnerFetch,
  type RunnerHostAdapters,
  type RunRequest,
} from "../src/effect";

export const NOW = 1_700_000_000_000;
export const SLOW = 20_000;

export function request(
  overrides: Partial<RunRequest> & { source: string },
): RunRequest {
  return {
    extensionId: "ext-test",
    entry: { kind: "action", name: "go" },
    grants: [],
    caller: { read: [], write: [] },
    now: NOW,
    limits: { cpuTimeoutMs: 2_000 },
    ...overrides,
  };
}

export const publicLookup = async () => ["93.184.216.34"];

export function run(req: RunRequest, adapters: RunnerHostAdapters = {}) {
  return Effect.provide(
    Effect.flatMap(ExtRunner, (runner) => runner.run(req)),
    ExtRunner.layer({ adapters: { lookup: publicLookup, ...adapters } }),
  );
}

export function recordingFetch() {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetch: RunnerFetch = async (url, init) => {
    calls.push({ url, headers: init.headers });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  return { calls, fetch };
}
