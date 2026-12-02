// Turn claims on the SDK backend, with real host processes running the real
// SDK against the replaying fake claude. The ledger is fed the host's activity
// the way the daemon feeds it (activity -> status sink -> ledger.apply), and the
// recovery pass asks the backend whether the host lives and delivers the
// continue through it, as the daemon's queued revive message does.

import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ClaudeSdkBackend, type ClaudeSdkBackendDeps } from "./backend.js";
import { fakeWorld, type FakeWorld } from "./testing/harness.js";
import type { SdkActivity } from "./protocol.js";
import { type TurnClaim } from "../turnClaims.js";

const castArgv = [
  process.execPath,
  path.join(import.meta.dir, "..", "main.ts"),
];
const worlds: FakeWorld[] = [];
const backends: ClaudeSdkBackend[] = [];
afterEach(async () => {
  for (const b of backends.splice(0))
    for (const c of b.conversations()) await b.stop(c, { forget: true });
  for (const w of worlds.splice(0)) w.cleanup();
});

const T = 600_000;

// Claude exited inside a live host: the host saved "stopped" and lingers for a
// moment with its pid alive. That is an exit, so the pass need not wait for the
// next watchdog tick.
test("a host whose Claude has stopped reads as exited while its process lingers", () => {
  const world = fakeWorld(["text"]);
  worlds.push(world);
  const spec = world.spec();
  fs.writeFileSync(
    path.join(world.hostDir, "conversations.json"),
    JSON.stringify({
      conv1: { sessionId: spec.sessionId, hostId: spec.sessionId, spec },
    }),
  );
  const backend = new ClaudeSdkBackend(
    {} as ClaudeSdkBackendDeps,
    world.hostDir,
    { noLaunchd: true },
  );
  const state = (status: string) =>
    fs.writeFileSync(
      path.join(world.hostDir, `${spec.sessionId}.json`),
      JSON.stringify({
        sessionId: spec.sessionId,
        claudeSessionId: spec.sessionId,
        conversationId: "conv1",
        pid: process.pid,
        status,
        init: null,
        pending: [],
        lastError: null,
        activity: null,
        startedAt: 0,
      }),
    );
  state("stopped");
  return backend.hostVerdict("conv1").then((v) => expect(v).toBe("exited"));
});
