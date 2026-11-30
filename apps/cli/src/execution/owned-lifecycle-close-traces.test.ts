import { expect, spyOn, test } from "bun:test";
import { until } from "../../../../tests/codex-driver-parity/peers.js";
import { fixture, item } from "./codex-owned-pilot-fixture.js";

const testTimeoutMs = 20_000;
const traceLeaseMs = 86_400_002;

function unconfirmedCleanup() {
  const f = fixture();
  const spawn = Bun.spawn;
  const kill = process.kill.bind(process);
  let deny = false;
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
  const killSpy = spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (deny && child && pid === -child.pid)
      throw Object.assign(new Error("fixture kill denied"), { code: "EPERM" });
    return kill(pid, signal);
  });
  return {
    f,
    child: () => child,
    denyCleanup() {
      deny = true;
    },
    async dispose() {
      spawnSpy.mockRestore();
      killSpy.mockRestore();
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

      trace.denyCleanup();
      await f.runtime.processWorkUpdate([
        {
          ...item(f.pilotRequest, f.ready(f.pilotRequest)),
          restartGeneration: 1,
        },
      ]);

      expect(
        f.logs.some(
          (line) =>
            line.includes("[owned-codex] work failed for pilot") &&
            line.includes("Owned Codex cleanup could not be confirmed"),
        ),
      ).toBe(true);
      expect(f.pilot.children.get("pilot", 1)).toBe(old);
      expect(old.gracefulRestart).toBe(true);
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

      trace.denyCleanup();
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
