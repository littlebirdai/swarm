import { expect, spyOn, test } from "bun:test";
import { until } from "../../../../tests/codex-driver-parity/peers.js";
import { strictStub } from "../test-helpers/strictStub.js";
import { startOwnedPilotSession } from "./codex-pilot-cleanup.js";
import type { OwnedRuntimeProfile } from "./driver.js";
import type { PilotOptions } from "./codex-pilot-settings.js";
import { fixture, item } from "./codex-owned-pilot-fixture.js";

const testTimeoutMs = 20_000;
const traceLeaseMs = 86_400_002;

function unconfirmedCleanup() {
  const f = fixture();
  const spawn = Bun.spawn;
  const kill = process.kill.bind(process);
  let child: ReturnType<typeof Bun.spawn> | undefined;
  const spawnSpy = spyOn(Bun, "spawn").mockImplementation(((
    ...args: Parameters<typeof Bun.spawn>
  ) => {
    const launched = Reflect.apply(spawn, Bun, args) as ReturnType<
      typeof Bun.spawn
    >;
    const spec = args[0];
    if (
      spec &&
      "cmd" in spec &&
      Array.isArray(spec.cmd) &&
      spec.cmd[0] === f.appServer.executable
    )
      child = launched;
    return launched;
  }) as typeof Bun.spawn);
  return {
    f,
    child: () => child,
    async dispose() {
      spawnSpy.mockRestore();
      const launched = child;
      if (launched) {
        try {
          kill(-launched.pid, "SIGKILL");
        } catch (error) {
          if (
            !(
              error instanceof Error &&
              "code" in error &&
              (error.code === "ESRCH" || error.code === "EPERM")
            )
          )
            throw error;
        }
        await launched.exited;
      }
      await f.dispose();
    },
  };
}

test(
  "T61 observed: a restart whose old child close is unconfirmed fails the work item, spawns no new pilot, and keeps the old child in the map",
  async () => {
    const trace = unconfirmedCleanup();
    const { f } = trace;
    try {
      await f.runtime.processWorkUpdate([item(f.pilotRequest)]);
      const old = f.pilot.children.get("pilot", 1)!;
      expect(old.claimed).toBe(true);
      const launchedPid = trace.child()!.pid;

      const session = old.promptState()!.session;
      using close = spyOn(session, "close").mockResolvedValue({
        status: "failed",
        code: "FIXTURE_STUCK",
        message: "Process did not exit",
      });
      using gone = spyOn(session, "processGone").mockReturnValue(false);
      using terminate = spyOn(session, "terminate").mockReturnValue({
        status: "failed",
        code: "FIXTURE_STUCK",
        message: "Process did not exit",
      });
      let now = 0;
      using time = spyOn(performance, "now").mockImplementation(
        () => (now += 31_000),
      );
      await f.runtime.processWorkUpdate([
        {
          ...item(f.pilotRequest, f.ready(f.pilotRequest)),
          restartGeneration: 1,
        },
      ]);

      expect(f.pilot.children.get("pilot", 1)).toBe(old);
      expect(old.execution.restarting).toBe(true);
      expect(old.closed).toBe(true);
      expect(f.pilot.getProcessIds()).toEqual([launchedPid]);
      expect(f.actions).not.toContain("edge:release");
    } finally {
      await trace.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "T62 observed: an unconfirmed close clears the lease renewal timer and schedules no new renewal",
  async () => {
    const trace = unconfirmedCleanup();
    const { f } = trace;
    const renewalTimers: unknown[] = [];
    const cleared: unknown[] = [];
    const schedule = globalThis.setTimeout;
    const unschedule = globalThis.clearTimeout;
    const setSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      ...args: Parameters<typeof setTimeout>
    ) => {
      const timer = Reflect.apply(schedule, globalThis, args);
      if (args[1] === traceLeaseMs / 2) renewalTimers.push(timer);
      return timer;
    }) as typeof setTimeout);
    const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((
      timer: Parameters<typeof clearTimeout>[0],
    ) => {
      cleared.push(timer);
      return Reflect.apply(unschedule, globalThis, [timer]);
    }) as typeof clearTimeout);
    try {
      f.claimResponses.push(
        Response.json({
          v: 1,
          status: "granted",
          session: "pilot",
          run: 1,
          fencing_token: "edge-lease",
          lease_ms: traceLeaseMs,
          last_pane_instance: 0,
          last_event_seq: 0,
        }),
      );
      await f.runtime.processWorkUpdate([item(f.pilotRequest)]);
      expect(renewalTimers).toHaveLength(1);

      const session = f.pilot.children.get("pilot", 1)!.promptState()!.session;
      using close = spyOn(session, "close").mockResolvedValue({
        status: "failed",
        code: "FIXTURE_STUCK",
        message: "Process did not exit",
      });
      using gone = spyOn(session, "processGone").mockReturnValue(false);
      await f.runtime.stop();

      expect(f.logs.join("\n")).toContain("cleanup could not be confirmed");
      expect(cleared).toContain(renewalTimers[0]);
      expect(renewalTimers).toHaveLength(1);
      expect(f.actions).not.toContain("edge:renew");
      expect(f.actions).not.toContain("edge:release");
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
      await trace.dispose();
    }
  },
  testTimeoutMs,
);

test("a failed startup with unconfirmed cleanup records ambiguity and preserves the close error", async () => {
  const f = fixture();
  try {
    const profile = strictStub<OwnedRuntimeProfile>("profile", {
      agent: "codex",
      async start() {
        throw new Error("Startup failed");
      },
    });
    const { result } = await startOwnedPilotSession(
      profile,
      f.pilotRequest,
      async () => {
        throw new Error("Unexpected provider open");
      },
      async () => {
        throw new Error("Process did not exit");
      },
      {
        display: strictStub<PilotOptions["display"]>("display"),
        log: () => {},
      },
    );
    expect(result).toMatchObject({
      state: "ambiguous",
      failure: {
        message: "Startup failed",
        details: { closeError: "Process did not exit" },
      },
    });
  } finally {
    await f.dispose();
  }
});
