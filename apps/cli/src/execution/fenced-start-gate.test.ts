import { describe, expect, test } from "bun:test";
import { FENCED_RUNTIME_CAPABILITIES } from "@codecast/agent-clients/executionBinding";
import {
  decideStart,
  type MemoryBrakeSample,
  type StartDecision,
  type StartRequest,
} from "@codecast/machines/memory-brake";
import type { ExecutionConvexTransport } from "./convexControlPlane.js";
import type { RuntimeDriver } from "./driver.js";
import { FencedStartGate, hostLiveRuns } from "./fenced-start-gate.js";
import { InMemoryExecutionOperationJournal } from "./local-journal.js";
import { DaemonExecutionRuntime } from "./runtime-rail.js";

const MINUTE = 60_000;

function host(pressure: MemoryBrakeSample["pressure"], live = 0) {
  const clock = { now: 1_000_000 };
  const samples: MemoryBrakeSample[] = [];
  const observe = () => samples.push({ at: clock.now, pressure });
  observe();
  const asked: StartRequest[] = [];
  const gate = new FencedStartGate({
    decide: async (request) => {
      asked.push(request);
      return decideStart(samples, request, clock.now);
    },
    liveRuns: () => live,
    now: () => clock.now,
  });
  return { clock, observe, gate, asked };
}

describe("the fenced start gate", () => {
  test("normal load starts every background start", async () => {
    const h = host("normal", 3);
    const outcomes = await Promise.all(
      ["a", "b", "c"].map((id) => h.gate.admit(id)),
    );
    expect(outcomes.map((o) => o.kind)).toEqual(["start", "start", "start"]);
  });

  test("concurrent starts at zero live runs under pressure admit one first run and hold the rest", async () => {
    const h = host("critical", 0);
    const outcomes = await Promise.all(
      ["a", "b", "c"].map((id) => h.gate.admit(id)),
    );
    expect(outcomes.map((o) => o.kind)).toEqual(["start", "hold", "hold"]);
    expect(h.asked.map((r) => r.activeRuns)).toEqual([0, 1, 1]);
  });

  test("a held start keeps its hold time and is released at the maximum hold", async () => {
    const h = host("critical", 2);
    const first = await h.gate.admit("a");
    expect(first).toEqual({ kind: "hold", notBeforeMs: h.clock.now + 15_000 });
    h.clock.now += 10 * MINUTE - 1;
    h.observe();
    expect((await h.gate.admit("a")).kind).toBe("hold");
    h.clock.now += 1;
    expect((await h.gate.admit("a")).kind).toBe("start");
  });

  test("a killed conversation loses its hold, so a later start holds afresh", async () => {
    const h = host("critical", 2);
    await h.gate.admit("a");
    h.clock.now += 10 * MINUTE;
    h.observe();
    h.gate.retain(new Set());
    expect(await h.gate.admit("a")).toEqual({
      kind: "hold",
      notBeforeMs: h.clock.now + 15_000,
    });
  });

  test("a live owned fenced session counts as a live run, so a background start under pressure is held", async () => {
    const children = [{ closed: false }, { closed: true }];
    expect(hostLiveRuns(0, children)).toBe(1);
    const h = host("critical", hostLiveRuns(0, children));
    expect((await h.gate.admit("background")).kind).toBe("hold");
    expect(h.asked[0]?.activeRuns).toBe(1);
  });

  test("closing the gate while a decision is in flight cancels the start", async () => {
    let answer: (decision: StartDecision) => void = () => {};
    const gate = new FencedStartGate({
      decide: () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
      liveRuns: () => 0,
    });
    const pending = gate.admit("a");
    await Promise.resolve();
    gate.close();
    answer({ admit: true, via: "clear", reason: null });
    expect(await pending).toEqual({ kind: "cancelled" });
    expect(await gate.admit("b")).toEqual({ kind: "cancelled" });
  });

  test("an aborted supervisor never admits: cancelled after close, held before it", async () => {
    const lifetime = new AbortController();
    const gate = new FencedStartGate({
      decide: () =>
        new Promise((_resolve, reject) => {
          if (lifetime.signal.aborted) reject(new Error("aborted"));
          lifetime.signal.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        }),
      liveRuns: () => 0,
      now: () => 0,
    });
    const before = gate.admit("a");
    lifetime.abort();
    expect(await before).toEqual({ kind: "hold", notBeforeMs: 15_000 });
    const during = gate.admit("b");
    gate.close();
    expect(await during).toEqual({ kind: "cancelled" });
  });
});

function requestWire(conversationId: string) {
  return {
    target: {
      conversationId,
      epoch: 1,
      requestedAgent: "codex",
      transport: "app-server",
      projectPath: "/work/project",
    },
    configuration: { revision: 1 },
    ownerDeviceId: "device-1",
    daemonBootId: "boot-1",
    requiredCapabilities: [...FENCED_RUNTIME_CAPABILITIES],
    protocolVersion: 1,
    trigger: "recovery",
  };
}

function freshStart(conversationId: string, background: boolean) {
  return {
    conversationId,
    currentEpoch: 1,
    ...(background ? { startPriority: "background" } : {}),
    bindings: [
      {
        state: "requested",
        daemonBootMatch: true,
        request: requestWire(conversationId),
      },
    ],
  };
}

const codexDriver: RuntimeDriver = {
  id: "test-codex-app-server",
  transport: "app-server",
  supportedAgents: new Set(["codex"]),
  capabilities: [...FENCED_RUNTIME_CAPABILITIES],
  async start() {
    throw new Error("a rejected claim must not start");
  },
  async adopt() {
    return { state: "unknown", failure: { code: "NO", message: "no" } };
  },
  async deliver() {
    return { state: "delivered" };
  },
  async stop() {},
  async quarantine() {},
};

function rail(pressure: MemoryBrakeSample["pressure"], live: number) {
  const h = host(pressure, live);
  const claims: string[] = [];
  const transport: ExecutionConvexTransport = {
    async executionControlQuery() {
      return { work: [], pendingWorktreeRetirements: [] };
    },
    async executionControlMutation(name, args) {
      if (name === "claimExecutionStart") {
        claims.push(String(args.conversation_id));
        return {
          state: "rejected",
          failure: { code: "TEST_STOP", message: "stop after the claim" },
        };
      }
      throw new Error(`unexpected mutation ${name}`);
    },
  };
  const runtime = new DaemonExecutionRuntime({
    transport,
    ownerDeviceId: "device-1",
    daemonBootId: "boot-1",
    drivers: [codexDriver],
    journal: new InMemoryExecutionOperationJournal(),
    startGate: h.gate,
  });
  const apply = (items: unknown[]) =>
    runtime.processWorkUpdate(items).catch(() => {});
  return { ...h, claims, runtime, apply };
}

describe("the fenced rail start gate", () => {
  test("an online local background start waits under pressure and claims nothing", async () => {
    const r = rail("critical", 1);
    await r.apply([freshStart("conversation-held", true)]);
    expect(r.claims).toEqual([]);
    await r.runtime.stop();
  });

  test("a start without the background mark claims at once under pressure", async () => {
    const r = rail("critical", 1);
    await r.apply([freshStart("conversation-urgent", false)]);
    expect(r.claims).toEqual(["conversation-urgent"]);
    await r.runtime.stop();
  });

  test("a background start claims at once at normal load", async () => {
    const r = rail("normal", 4);
    await r.apply([freshStart("conversation-calm", true)]);
    expect(r.claims).toEqual(["conversation-calm"]);
    await r.runtime.stop();
  });

  test("a held start claims once it reaches the maximum hold", async () => {
    const r = rail("critical", 1);
    await r.apply([freshStart("conversation-held", true)]);
    r.clock.now += 10 * MINUTE;
    r.observe();
    await r.apply([freshStart("conversation-held", true)]);
    expect(r.claims).toEqual(["conversation-held"]);
    await r.runtime.stop();
  });

  test("a stopped rail never claims a held start", async () => {
    const r = rail("critical", 1);
    await r.apply([freshStart("conversation-held", true)]);
    await r.runtime.stop();
    r.clock.now += 10 * MINUTE;
    r.observe();
    await r.apply([freshStart("conversation-held", true)]);
    expect(r.claims).toEqual([]);
  });
});
