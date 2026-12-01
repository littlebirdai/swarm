import { expect, spyOn, test } from "bun:test";
import { until } from "../../../../tests/codex-driver-parity/peers.js";
import { strictStub } from "../test-helpers/strictStub.js";
import type { ProviderOwnedSession } from "@codecast/provider-adapter";
import {
  closeOwnedProvider,
  startOwnedPilotSession,
} from "./codex-pilot-cleanup.js";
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
  "T61: a stuck restart reports the process and retries until it can reopen",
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
          resumeGeneration: 1,
        },
      ]);

      expect(f.pilot.children.get("pilot", 1)).toBe(old);
      expect(old.execution.restarting).toBe(true);
      expect(old.closed).toBe(true);
      expect(f.pilot.getProcessIds()).toEqual([launchedPid]);
      expect(f.actions).not.toContain("edge:release");
      expect(f.setSessionErrorCalls).toContainEqual(
        expect.objectContaining({
          conversationId: "pilot",
          error: expect.stringContaining("did not exit"),
        }),
      );
      time.mockRestore();
      close.mockRestore();
      terminate.mockRestore();
      gone.mockRestore();
      await session.close();
      expect(session.processGone?.()).toBe(true);
      await until(() => {
        const child = f.pilot.children.get("pilot", 1);
        return child !== old && child?.claimed === true;
      }, "the deferred restart opens a successor only after exit");
      expect(f.actions).toContain("edge:release");
    } finally {
      await trace.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "T62: the stuck child renews as stopping until it exits",
  async () => {
    const trace = unconfirmedCleanup();
    const { f } = trace;
    const schedule = globalThis.setTimeout;
    let renew: (() => void) | undefined;
    using timer = spyOn(globalThis, "setTimeout").mockImplementation(((
      ...args: Parameters<typeof setTimeout>
    ) => {
      if (args[1] === traceLeaseMs / 2) renew = args[0] as () => void;
      return Reflect.apply(schedule, globalThis, args);
    }) as typeof setTimeout);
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
      const child = f.pilot.children.get("pilot", 1)!;
      const session = child.promptState()!.session;
      const failed = {
        status: "failed",
        code: "FIXTURE_STUCK",
        message: "Process did not exit",
      } as const;
      using close = spyOn(session, "close").mockResolvedValue(failed);
      using gone = spyOn(session, "processGone").mockReturnValue(false);
      using terminate = spyOn(session, "terminate").mockReturnValue(failed);
      let now = performance.now();
      using time = spyOn(performance, "now").mockImplementation(
        () => (now += 31_000),
      );
      await expect(child.close()).rejects.toThrow(
        "cleanup could not be confirmed",
      );
      time.mockRestore();
      expect(child.execution.stuck).toBe(true);
      expect(renew).toBeDefined();
      renew!();
      await until(
        () => f.renewalRequests.length === 1,
        "the stuck child renews",
      );
      expect(f.renewalRequests).toMatchObject([{ stopping: true }]);
      expect(f.actions).not.toContain("edge:release");
      close.mockRestore();
      gone.mockRestore();
      terminate.mockRestore();
      await session.close();
      await child.close();
      expect(f.actions).toContain("edge:release");
    } finally {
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

test("shutdown terminates an unclosed provider within the drain", async () => {
  let terminated = false;
  const session = strictStub<ProviderOwnedSession>("provider", {
    close: async () => ({
      status: "failed",
      code: "STUCK",
      message: "Close failed",
    }),
    processGone: () => terminated,
    terminate() {
      terminated = true;
      return { status: "closed" };
    },
  });
  expect(
    await closeOwnedProvider(() => {}, session, undefined, true),
  ).toMatchObject({ stopped: true });
  expect(terminated).toBe(true);
});
