import { OwnedPilotLeaseRenewal } from "./codex-pilot-cleanup.js";
import { expect, spyOn, test } from "bun:test";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { until } from "../../../../tests/codex-driver-parity/peers.js";
import { parkingMemoryRoots, sampleParkingMemory } from "../memory-parking.js";
import { fixture, item } from "./codex-owned-pilot-fixture.js";
import { OWNED_RUNTIMES } from "@codecast/agent-clients/executionBinding";
import type { CodexOwnedPilot } from "./codex-owned-pilot.js";

test("a registered boot owns two Codex sessions and leaves an unmarked session on the legacy driver", async () => {
  const f = fixture("receipt");
  try {
    f.initial([
      item(f.pilotRequest),
      item(f.newRequest),
      item(f.legacyRequest),
    ]);
    await f.runtime.start();
    expect(f.logs).toEqual([
      expect.stringMatching(/^\[owned-codex\] Codex .* runs owned sessions/u),
    ]);

    expect(f.bootRegistrations[0]).toMatchObject({ registration_seq: 1 });
    expect(f.bootRegistrations.at(-1)?.agent_statuses).toContainEqual({
      agent: "codex",
      status: "owned",
    });
    expect(f.workSubscription().args).not.toHaveProperty("owned_agents");
    expect(f.permitSessions).toContain("pilot");
    expect(f.permitSessions).toContain("new");
    expect(f.permitSessions).not.toContain("legacy");
    for (const request of [f.pilotRequest, f.newRequest])
      expect(f.ready(request).handle).toStartWith(
        OWNED_RUNTIMES.codex.checkpointPrefix,
      );
    expect(f.ready(f.newRequest).capabilities).toContain(
      STEER_BATON_CAPABILITY,
    );
    expect(f.actions).toContain("legacy-start:legacy:1");
    expect(f.actions).toContain("legacy-deliver:legacy:1:1");
    const child = f.pilot.pilotFor(f.pilotRequest);
    const binding = f.ready(f.pilotRequest);
    await f.driver.stop(binding);
    expect(f.releasedSessions).toEqual(["pilot"]);
    expect(child?.ownsThread(binding.runtimeId)).toBe(false);
    const next = f.pilot.pilotFor(f.pilotRequest);
    expect(next).toBeDefined();
    expect(next).not.toBe(child);
    f.permitSessions.length = 0;
    await f.runtime.processWorkUpdate([
      item(f.newRequest, f.ready(f.newRequest)),
    ]);
    expect(f.permitSessions).toEqual(["new"]);
  } finally {
    await f.dispose();
  }
});

test("a lease loss on the original pilot leaves the second Codex session able to read permits", async () => {
  const f = fixture("receipt");
  const renewal = Promise.withResolvers<void>();
  f.rejectRenewalAfter(renewal.promise);
  try {
    f.initial([item(f.pilotRequest), item(f.newRequest)]);
    await f.runtime.start();
    expect(f.logs).toEqual([
      expect.stringMatching(/^\[owned-codex\] Codex .* runs owned sessions/u),
    ]);

    renewal.resolve();
    await until(
      () => f.releasedSessions.includes("pilot"),
      "the expired session releases its runtime",
    );
    expect(f.releasedSessions).toEqual(["pilot"]);
    f.permitSessions.length = 0;
    await f.runtime.processWorkUpdate([
      item(f.pilotRequest, f.ready(f.pilotRequest)),
      item(f.newRequest, f.ready(f.newRequest)),
    ]);
    expect(f.permitSessions).toEqual(["new"]);
  } finally {
    renewal.resolve();
    await f.dispose();
  }
});

test("memory parking attributes live owned Codex processes to their conversations", async () => {
  const f = fixture("receipt");
  try {
    f.initial([item(f.pilotRequest), item(f.newRequest)]);
    await f.runtime.start();

    const first = f.ready(f.pilotRequest);
    const second = f.ready(f.newRequest);
    const firstPid = f.pilot.pilotFor(f.pilotRequest)?.getProcessId();
    const secondPid = f.pilot.pilotFor(f.newRequest)?.getProcessId();
    expect(firstPid).toBeNumber();
    expect(secondPid).toBeNumber();
    expect(firstPid).not.toBe(secondPid);
    expect(f.pilot.getProcessId()).toBeUndefined();
    expect(f.pilot.getProcessIds().sort((a, b) => a - b)).toEqual(
      [firstPid!, secondPid!].sort((a, b) => a - b),
    );

    const legacyPid = 900_001;
    expect(f.pilot.ownsThread(first.runtimeId)).toBe(true);
    expect(f.pilot.ownsThread(second.runtimeId)).toBe(true);
    const memory = await sampleParkingMemory(
      100 * 1024,
      parkingMemoryRoots(new Map([["legacy", { pid: legacyPid }]]), f.pilot),
      () => {},
      async () => `${firstPid} 1 45\n${secondPid} 1 50\n${legacyPid} 1 20`,
    );
    expect(memory?.usedBytes).toBe(115 * 1024);
    expect(memory?.rssBySession).toEqual(
      new Map([
        ["legacy", 20 * 1024],
        ["pilot", 45 * 1024],
        ["new", 50 * 1024],
      ]),
    );

    await f.driver.stop(first);
    expect(f.pilot.getProcessIds()).toEqual([secondPid!]);
    await f.driver.stop(second);
    expect(f.pilot.getProcessIds()).toEqual([]);
  } finally {
    await f.dispose();
  }
});

test.each(["online", "offline"])(
  "an explicit resume reattaches the ready checkpoint once without restarting a sibling after an %s release",
  async (network) => {
    const f = fixture("receipt");
    const retryAfterMs = 1_337;
    const schedule = globalThis.setTimeout;
    const retries: (() => void)[] = [];
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const handle = schedule(callback, delay, ...args);
      if (delay === retryAfterMs) {
        clearTimeout(handle);
        retries.push(() => callback(...args));
      }
      return handle;
    }) as typeof setTimeout);
    try {
      f.initial([item(f.newRequest), item(f.pilotRequest)]);
      await f.runtime.start();
      const ready = f.ready(f.newRequest);
      const sibling = f.ready(f.pilotRequest);
      if (network === "offline") {
        const release = Promise.withResolvers<void>();
        f.pauseRelease(release.promise);
        const stopped = f.driver.stop(ready);
        await f.releasing.promise;
        release.reject(new Error("offline"));
        await stopped;
        expect(f.logs).toContain(
          "[owned-codex] lease release failed: Error: offline",
        );
        f.pauseRelease(Promise.resolve());
        f.claimResponses.push(
          Response.json({ v: 1, status: "busy", retry_after_ms: retryAfterMs }),
        );
      } else {
        await f.driver.stop(ready);
      }
      f.permitSessions.length = 0;
      await f.runtime.processWorkUpdate([item(f.newRequest, ready)]);
      expect(f.permitSessions).toEqual([]);

      const resumed = { ...item(f.newRequest, ready), resumeGeneration: 1 };
      await f.runtime.processWorkUpdate([resumed]);
      if (network === "offline") {
        expect(f.permitSessions).toEqual([]);
        expect(retries).toHaveLength(1);
        retries[0]!();
        await f.runtime.processWorkUpdate([]);
      }
      expect(f.permitSessions).toEqual(["new", "new"]);
      expect(f.ready(f.newRequest)).toEqual(ready);
      expect(f.ready(f.pilotRequest)).toEqual(sibling);

      await f.driver.stop(ready);
      f.permitSessions.length = 0;
      await f.runtime.processWorkUpdate([
        resumed,
        item(f.pilotRequest, sibling),
      ]);
      expect(f.permitSessions).toEqual(["pilot"]);
      expect(f.releasedSessions).toEqual(["new", "new"]);
    } finally {
      timer.mockRestore();
      await f.dispose();
    }
  },
);

function cleanupHandles(pilot: CodexOwnedPilot) {
  return pilot as unknown as {
    session: import("@codecast/provider-adapter").ProviderOwnedSession;
    adapter: import("@codecast/provider-adapter").ProviderAdapterClient;
    delivery: { clearImages(): Promise<void> };
  };
}

test("an unconfirmed child stays quarantined until its provider process is gone", async () => {
  const f = fixture("receipt");
  try {
    await f.runtime.processWorkUpdate([item(f.newRequest)]);
    const binding = f.ready(f.newRequest);
    const child = f.pilot.pilotFor(f.newRequest)!;
    const { session, adapter, delivery } = cleanupHandles(child);
    const dispose = adapter.dispose.bind(adapter);
    const close = spyOn(session, "close").mockRejectedValue(
      new Error("provider close rejected"),
    );
    const attemptedDisposal = spyOn(adapter, "dispose").mockRejectedValue(
      new Error("dispose rejected"),
    );
    const images = spyOn(delivery, "clearImages");
    const terminate = spyOn(session, "terminate").mockReturnValue({
      status: "failed",
      code: "stuck",
      message: "still alive",
    });
    const confirm = spyOn(session, "processGone").mockReturnValue(false);
    let elapsed = performance.now();
    const clock = spyOn(performance, "now").mockImplementation(
      () => (elapsed += 30_001),
    );
    try {
      let failure: unknown;
      try {
        await f.driver.stop(binding);
      } catch (error) {
        failure = error;
      }
      clock.mockRestore();
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain(
        "cleanup could not be confirmed",
      );
      expect(attemptedDisposal).not.toHaveBeenCalled();
      expect(terminate).toHaveBeenCalledTimes(3);
      expect(images).toHaveBeenCalledTimes(1);
      const stuck = f.setSessionErrorCalls.find(
        ({ conversationId, error }) =>
          conversationId === "new" && error?.includes("did not exit"),
      );
      expect(stuck).toBeDefined();
      expect(f.pilot.pilotFor(f.newRequest)).toBe(child);
      expect(f.releasedSessions).toEqual([]);
      const claims = f.actions.filter((action) => action === "edge:claim");
      const resumed = { ...item(f.newRequest, binding), resumeGeneration: 1 };
      await f.runtime.processWorkUpdate([resumed]);
      expect(f.actions.filter((action) => action === "edge:claim")).toEqual(
        claims,
      );
      expect(f.releasedSessions).toEqual([]);

      confirm.mockRestore();
      terminate.mockRestore();
      await dispose();
      expect(session.processGone?.()).toBe(true);
      await f.runtime.processWorkUpdate([resumed]);
      expect(f.releasedSessions).toEqual(["new"]);
      expect(f.setSessionErrorCalls).toContainEqual(
        expect.objectContaining({
          conversationId: "new",
          error: undefined,
          onlyIfEquals: stuck!.error,
        }),
      );
      expect(f.pilot.pilotFor(f.newRequest)).not.toBe(child);
      expect(
        f.actions.filter((action) => action === "edge:claim"),
      ).toHaveLength(claims.length + 1);
    } finally {
      clock.mockRestore();
      confirm.mockRestore();
      terminate.mockRestore();
      close.mockRestore();
      attemptedDisposal.mockRestore();
      images.mockRestore();
      await dispose();
    }
  } finally {
    await f.dispose();
  }
});

test.each(["adapter", "images"])(
  "confirmed provider stop releases its lease even if %s cleanup throws",
  async (failingStep) => {
    const f = fixture("receipt");
    try {
      await f.runtime.processWorkUpdate([item(f.newRequest)]);
      const child = f.pilot.pilotFor(f.newRequest)!;
      const { adapter, delivery } = cleanupHandles(child);
      const dispose = adapter.dispose.bind(adapter);
      const adapterCleanup = spyOn(adapter, "dispose");
      const images = spyOn(delivery, "clearImages");
      try {
        if (failingStep === "adapter") {
          adapterCleanup.mockImplementation(async () => {
            await dispose();
            throw new Error("adapter disposal failed");
          });
        } else {
          images.mockImplementation(() => {
            throw new Error("image cleanup failed");
          });
        }
        await f.driver.stop(f.ready(f.newRequest));
        expect(adapterCleanup).toHaveBeenCalledTimes(1);
        expect(images).toHaveBeenCalledTimes(1);
        expect(f.releasedSessions).toEqual(["new"]);
        expect(f.pilot.pilotFor(f.newRequest)).not.toBe(child);
      } finally {
        images.mockRestore();
        adapterCleanup.mockRestore();
      }
    } finally {
      await f.dispose();
    }
  },
);

test("an explicit resume backs off after two busy lease responses", async () => {
  const f = fixture("receipt");
  const schedule = globalThis.setTimeout;
  const retryAfterMs = 1_337;
  const retries: { delay: number; run(): void }[] = [];
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    const handle = schedule(callback, delay, ...args);
    if (delay === retryAfterMs || delay === retryAfterMs * 2) {
      clearTimeout(handle);
      retries.push({ delay, run: () => callback(...args) });
    }
    return handle;
  }) as typeof setTimeout);
  try {
    await f.runtime.processWorkUpdate([item(f.newRequest)]);
    const binding = f.ready(f.newRequest);
    await f.driver.stop(binding);
    f.permitSessions.length = 0;
    for (let i = 0; i < 2; i++) {
      f.claimResponses.push(
        Response.json({ v: 1, status: "busy", retry_after_ms: retryAfterMs }),
      );
    }
    const work = [{ ...item(f.newRequest, binding), resumeGeneration: 1 }];
    await f.runtime.processWorkUpdate(work);
    expect(retries.map(({ delay }) => delay)).toEqual([retryAfterMs]);
    const claims = f.actions.filter((action) => action === "edge:claim");
    await f.runtime.processWorkUpdate(work);
    expect(f.actions.filter((action) => action === "edge:claim")).toEqual(
      claims,
    );
    retries[0]!.run();
    await f.runtime.processWorkUpdate([]);
    expect(retries.map(({ delay }) => delay)).toEqual([
      retryAfterMs,
      retryAfterMs * 2,
    ]);
    expect(f.permitSessions).toEqual([]);
    retries[1]!.run();
    await f.runtime.processWorkUpdate([]);
    expect(f.permitSessions).toEqual(["new", "new"]);
  } finally {
    timer.mockRestore();
    await f.dispose();
  }
});

test("exhausting busy lease retries publishes a session error, closes the child, and waits for a change before retrying", async () => {
  const f = fixture("receipt");
  const schedule = globalThis.setTimeout;
  const retryAfterMs = 1_337;
  const expectedDelays = new Set([1_337, 2_674, 5_348, 10_696, 21_392, 30_000]);
  const retries: { delay: number; run(): void }[] = [];
  let timer: ReturnType<typeof spyOn> | undefined;
  try {
    await f.runtime.processWorkUpdate([item(f.newRequest)]);
    const binding = f.ready(f.newRequest);
    await f.driver.stop(binding);
    f.permitSessions.length = 0;
    f.statuses.length = 0;
    f.sessionErrors.length = 0;
    timer = spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const handle = schedule(callback, delay, ...args);
      if (delay !== undefined && expectedDelays.has(delay)) {
        clearTimeout(handle);
        retries.push({ delay, run: () => callback(...args) });
      }
      return handle;
    }) as typeof setTimeout);
    for (let i = 0; i < 9; i++) {
      f.claimResponses.push(
        Response.json({ v: 1, status: "busy", retry_after_ms: retryAfterMs }),
      );
    }
    const baseClaims = f.actions.filter(
      (action) => action === "edge:claim",
    ).length;
    const work = [{ ...item(f.newRequest, binding), resumeGeneration: 1 }];
    await f.runtime.processWorkUpdate(work);
    const child = f.pilot.pilotFor(f.newRequest)!;
    expect(child.closed).toBe(false);

    let executed = 0;
    while (executed < retries.length) {
      retries[executed++]!.run();
      await f.runtime.processWorkUpdate([]);
    }

    expect(retries.map(({ delay }) => delay)).toEqual([
      1_337, 2_674, 5_348, 10_696, 21_392, 30_000, 30_000, 30_000,
    ]);
    const claimsAfterExhaustion = f.actions.filter(
      (action) => action === "edge:claim",
    ).length;
    expect(claimsAfterExhaustion - baseClaims).toBe(9);
    expect(child.closed).toBe(true);
    expect(f.statuses).toEqual(["stopped"]);
    expect(f.sessionErrors).toEqual([
      {
        conversationId: "new",
        error:
          "Could not resume this session: the previous run still holds its lease.",
        force: true,
      },
    ]);

    await f.runtime.processWorkUpdate(work);
    await f.runtime.processWorkUpdate([item(f.newRequest, binding)]);
    expect(f.actions.filter((action) => action === "edge:claim").length).toBe(
      claimsAfterExhaustion,
    );
    expect(retries).toHaveLength(8);

    f.claimResponses.push(
      Response.json({ v: 1, status: "busy", retry_after_ms: retryAfterMs }),
    );
    await f.runtime.processWorkUpdate([
      { ...item(f.newRequest, binding), resumeGeneration: 2 },
    ]);
    expect(retries).toHaveLength(9);
    expect(f.pilot.pilotFor(f.newRequest)).not.toBe(child);
    retries[8]!.run();
    await f.runtime.processWorkUpdate([]);
    expect(f.permitSessions).toEqual(["new", "new"]);
    expect(f.sessionErrors).toEqual([
      {
        conversationId: "new",
        error:
          "Could not resume this session: the previous run still holds its lease.",
        force: true,
      },
      {
        conversationId: "new",
        error: undefined,
        force: true,
      },
    ]);
  } finally {
    timer?.mockRestore();
    await f.dispose();
  }
});

test("a new pending delivery wakes a child parked by a crash or exhausted retries while unchanged updates stay parked", async () => {
  const f = fixture("receipt");
  const schedule = globalThis.setTimeout;
  const retryAfterMs = 1_337;
  const expectedDelays = new Set([1_337, 2_674, 5_348, 10_696, 21_392, 30_000]);
  const retries: { delay: number; run(): void }[] = [];
  let timer: ReturnType<typeof spyOn> | undefined;
  try {
    await f.runtime.processWorkUpdate([
      { ...item(f.newRequest), nextDeliverySequence: 1 },
    ]);
    const binding = f.ready(f.newRequest);
    const crashed = f.pilot.pilotFor(f.newRequest)!;
    const pid = crashed.getProcessId();
    expect(pid).toBeNumber();
    process.kill(pid!, "SIGTERM");
    await until(() => crashed.closed, "crashed child closes and parks");

    const claimsAfterCrash = f.actions.filter(
      (action) => action === "edge:claim",
    ).length;
    await f.runtime.processWorkUpdate([
      { ...item(f.newRequest, binding), nextDeliverySequence: 1 },
    ]);
    expect(f.actions.filter((action) => action === "edge:claim").length).toBe(
      claimsAfterCrash,
    );

    f.enqueue(1, false, "new");
    const afterCrashDelivery = f.runtime.processWorkUpdate([
      { ...item(f.newRequest, binding), nextDeliverySequence: 2 },
    ]);
    await until(
      () => f.deliveryRequests().length === 1,
      "fresh child sends message queued after crash",
    );
    const afterCrash = f.pilot.pilotFor(f.newRequest)!;
    expect(afterCrash).not.toBe(crashed);
    expect(f.deliveryRequests()[0]?.params?.clientUserMessageId).toBe(
      "codecast-delivery:delivery-1",
    );
    await f.sendFrame({
      frame: {
        method: "item/completed",
        params: {
          threadId: f.deliveryThread,
          turnId: "actual-turn-1",
          item: {
            type: "userMessage",
            id: "provider-item-1",
            clientId: "codecast-delivery:delivery-1",
            content: f.deliveryRequests()[0]?.params?.input,
          },
        },
      },
    });
    await afterCrashDelivery;
    await until(
      () =>
        f.events.some(
          (e) => e.kind === "receipt" && e.body.delivery_id === "delivery-1",
        ),
      "daemon records receipt for delivery-1",
    );
    await f.runtime.processWorkUpdate([
      { ...item(f.newRequest, binding), nextDeliverySequence: 2 },
    ]);
    expect(f.settlements).toContainEqual(
      expect.objectContaining({
        delivery_id: "delivery-1",
        outcome: "applied",
      }),
    );

    await f.driver.stop(binding);
    f.sessionErrors.length = 0;
    timer = spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const handle = schedule(callback, delay, ...args);
      if (delay !== undefined && expectedDelays.has(delay)) {
        clearTimeout(handle);
        retries.push({ delay, run: () => callback(...args) });
      }
      return handle;
    }) as typeof setTimeout);
    for (let i = 0; i < 9; i++) {
      f.claimResponses.push(
        Response.json({ v: 1, status: "busy", retry_after_ms: retryAfterMs }),
      );
    }
    const exhaustedWork = [
      {
        ...item(f.newRequest, binding),
        resumeGeneration: 1,
        nextDeliverySequence: 2,
      },
    ];
    await f.runtime.processWorkUpdate(exhaustedWork);
    const exhausted = f.pilot.pilotFor(f.newRequest)!;
    let executed = 0;
    while (executed < retries.length) {
      retries[executed++]!.run();
      await f.runtime.processWorkUpdate([]);
    }
    expect(exhausted.closed).toBe(true);
    const claimsAfterExhaustion = f.actions.filter(
      (action) => action === "edge:claim",
    ).length;

    await f.runtime.processWorkUpdate(exhaustedWork);
    expect(f.actions.filter((action) => action === "edge:claim").length).toBe(
      claimsAfterExhaustion,
    );

    f.enqueue(2, false, "new");
    const afterExhaustionDelivery = f.runtime.processWorkUpdate([
      {
        ...item(f.newRequest, binding),
        resumeGeneration: 1,
        nextDeliverySequence: 3,
      },
    ]);
    await until(
      () => f.deliveryRequests().length === 2,
      "fresh child sends message queued after retry exhaustion",
    );
    expect(f.pilot.pilotFor(f.newRequest)).not.toBe(exhausted);
    expect(f.deliveryRequests()[1]?.params?.clientUserMessageId).toBe(
      "codecast-delivery:delivery-2",
    );
    await f.sendFrame({
      frame: {
        method: "item/completed",
        params: {
          threadId: f.deliveryThread,
          turnId: "actual-turn-1",
          item: {
            type: "userMessage",
            id: "provider-item-2",
            clientId: "codecast-delivery:delivery-2",
            content: f.deliveryRequests()[1]?.params?.input,
          },
        },
      },
    });
    await afterExhaustionDelivery;
    await until(
      () =>
        f.events.some(
          (e) => e.kind === "receipt" && e.body.delivery_id === "delivery-2",
        ),
      "daemon records receipt for delivery-2",
    );
    await f.runtime.processWorkUpdate([
      {
        ...item(f.newRequest, binding),
        resumeGeneration: 1,
        nextDeliverySequence: 3,
      },
    ]);
    expect(f.settlements).toContainEqual(
      expect.objectContaining({
        delivery_id: "delivery-2",
        outcome: "applied",
      }),
    );
    expect(f.sessionErrors.at(-1)).toEqual({
      conversationId: "new",
      error: undefined,
      force: true,
    });
  } finally {
    timer?.mockRestore();
    await f.dispose();
  }
});

test("advancing resumeGeneration during a busy-lease backoff resets the retry budget", async () => {
  const f = fixture("receipt");
  const schedule = globalThis.setTimeout;
  const retryAfterMs = 1_337;
  const expectedDelays = new Set([1_337, 2_674, 5_348, 10_696, 21_392, 30_000]);
  const retries: { delay: number; run(): void }[] = [];
  let timer: ReturnType<typeof spyOn> | undefined;
  try {
    await f.runtime.processWorkUpdate([item(f.newRequest)]);
    const binding = f.ready(f.newRequest);
    await f.driver.stop(binding);
    f.permitSessions.length = 0;
    f.sessionErrors.length = 0;
    timer = spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const handle = schedule(callback, delay, ...args);
      if (delay !== undefined && expectedDelays.has(delay)) {
        clearTimeout(handle);
        retries.push({ delay, run: () => callback(...args) });
      }
      return handle;
    }) as typeof setTimeout);
    for (let i = 0; i < 10; i++) {
      f.claimResponses.push(
        Response.json({ v: 1, status: "busy", retry_after_ms: retryAfterMs }),
      );
    }
    await f.runtime.processWorkUpdate([
      { ...item(f.newRequest, binding), resumeGeneration: 1 },
    ]);
    const child = f.pilot.pilotFor(f.newRequest)!;
    for (let i = 0; i < 7; i++) {
      retries[i]!.run();
      await f.runtime.processWorkUpdate([]);
    }
    expect(retries).toHaveLength(8);
    expect(child.closed).toBe(false);

    await f.runtime.processWorkUpdate([
      { ...item(f.newRequest, binding), resumeGeneration: 2 },
    ]);
    expect(retries).toHaveLength(9);
    expect(retries[8]!.delay).toBe(retryAfterMs);
    expect(child.closed).toBe(false);
    expect(f.sessionErrors).toEqual([]);

    retries[8]!.run();
    await f.runtime.processWorkUpdate([]);
    expect(retries).toHaveLength(10);
    expect(retries[9]!.delay).toBe(retryAfterMs * 2);
    expect(child.closed).toBe(false);
    expect(f.sessionErrors).toEqual([]);

    retries[9]!.run();
    await f.runtime.processWorkUpdate([]);
    expect(f.permitSessions).toEqual(["new", "new"]);
  } finally {
    timer?.mockRestore();
    await f.dispose();
  }
});

test("stale renewals while stopping are logged and never restart the close ladder", async () => {
  const calls: object[] = [];
  const logs: string[] = [];
  const renewal = new OwnedPilotLeaseRenewal();
  const sent = Promise.withResolvers<void>();
  const failed = spyOn({ fail: () => {} }, "fail");
  try {
    renewal.schedule({
      claim: {
        v: 1,
        status: "granted",
        session: "stopping",
        run: 1,
        fencing_token: "fence",
        lease_ms: 30000,
        last_pane_instance: 0,
      },
      duration: 2,
      stopping: () => true,
      log: (message) => logs.push(message),
      snapshot: () => ({
        session: undefined,
        streamProgress: 0,
        display: undefined as never,
        currentProgress: () => 0,
        edge: (async (_operation: string, address: object) => {
          calls.push(address);
          if (calls.length === 2) sent.resolve();
          return { status: "stale" };
        }) as never,
      }),
      renewed: () => {},
      failed,
    });
    await sent.promise;
    expect(calls).toEqual([
      expect.objectContaining({ stopping: true }),
      expect.objectContaining({ stopping: true }),
    ]);
    expect(logs).toContainEqual(
      expect.stringContaining("lease renewal while stopping failed"),
    );
    expect(failed).not.toHaveBeenCalled();
  } finally {
    renewal.stop();
  }
});
