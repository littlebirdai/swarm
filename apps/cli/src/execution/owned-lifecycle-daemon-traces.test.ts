import { expect, spyOn, test } from "bun:test";
import { AccountLifecycleGate } from "../accountLifecycleGate.js";
import { claudeFixture } from "./claude-owned-fixture.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proveStoppedRuntime, stopOwnedMoveSource } from "./fenced-handoff.js";
import { reconcileOwnedWorktreeLocks } from "./owned-worktree.js";
import { parseWork } from "./work-feed-parser.js";
import { until } from "../../../../tests/codex-driver-parity/peers.js";
import {
  parkOwnedUnderPressure,
  parkingMemoryRoots,
  sampleParkingMemory,
} from "../memory-parking.js";
import {
  transitionOwnedPilotExecution,
  type OwnedPilotExecutionState,
} from "./codex-owned-children.js";
import {
  bindingFor,
  fixture,
  item,
  pending,
} from "./codex-owned-pilot-fixture.js";

const testTimeoutMs = 20_000;

test("owned processes supply their conversation IDs to memory parking", async () => {
  const parked: string[] = [];
  const owned = {
    ownsThread: (id: string) => id === "owned-thread",
    parkingCandidates: () => [
      {
        id: "idle",
        pid: 30,
        park: async () => {
          parked.push("idle");
          return true;
        },
      },
      { id: "busy", pid: 40, park: async () => false },
    ],
  };
  const roots = [
    ...parkingMemoryRoots(new Map([["owned-thread", { pid: 30 }]]), owned),
  ];
  expect(roots.map(([id]) => id)).toEqual(["idle", "busy"]);
  const memory = await sampleParkingMemory(
    100 * 1024,
    roots,
    () => {},
    async () => "30 1 60\n40 1 50",
  );
  expect(await parkOwnedUnderPressure(owned, memory!)).toBe(1);
  expect(parked).toEqual(["idle"]);
});

test(
  "an idle child parks cleanly and a later resume generation reopens it",
  async () => {
    const f = fixture();
    try {
      await f.runtime.processWorkUpdate([item(f.pilotRequest)]);
      expect(await f.runtime.parkOwnedConversation("pilot")).toBe(true);
      expect(f.pilot.children.get("pilot", 1)).toBeUndefined();
      expect(f.pilot.parkedRecord("pilot", 1)).toMatchObject({
        failures: 0,
        notBeforeMs: 0,
      });
      await f.runtime.processWorkUpdate([
        {
          ...item(f.pilotRequest, f.ready(f.pilotRequest)),
          resumeGeneration: 1,
        },
      ]);
      expect(f.pilot.children.get("pilot", 1)?.claimed).toBe(true);
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "T31 and T40: the old process exits before the next epoch opens and delivers at its event floor",
  async () => {
    const f = fixture("receipt-before-reply");
    try {
      f.initial([item(f.pilotRequest)]);
      await f.runtime.start();
      await until(
        () => f.pilot.children.get("pilot", 1)?.claimed === true,
        "epoch 1 is leased",
      );
      const old = f.pilot.children.get("pilot", 1)!;
      const pid = old.getProcessId()!;
      f.successor.requiredCapabilities = f.pilotRequest.requiredCapabilities;
      const base = f.events.at(-1)?.seq ?? 0;
      f.claimResponses.push(
        Response.json({
          v: 1,
          status: "granted",
          session: "pilot",
          run: 2,
          fencing_token: "edge-lease",
          lease_ms: 60_000,
          last_pane_instance: 0,
          last_event_seq: base,
          base_event_seq: base,
        }),
      );
      f.enqueue(7);
      f.queue[0] = { ...f.queue[0]!, run: 2 };
      f.workSubscription().onUpdate([
        {
          conversationId: "pilot",
          currentEpoch: 2,
          nextDeliverySequence: 7,
          bindings: [pending(f.successor)],
        },
      ]);
      await until(
        () => f.pilot.children.get("pilot", 2)?.claimed === true,
        "epoch 2 is leased",
      );
      expect(f.pilot.children.get("pilot", 1)).toBeUndefined();
      expect(() => process.kill(pid, 0)).toThrow();
      await until(
        () => f.deliveryRequests().length === 1,
        "epoch 2 reaches Codex",
      );
      const input = f.deliveryRequests()[0]!.params;
      await f.sendFrame({
        frame: {
          method: "turn/started",
          params: {
            threadId: f.deliveryThread,
            turn: { id: "actual-turn-1", status: "inProgress" },
          },
        },
      });
      await f.sendFrame({
        frame: {
          method: "item/completed",
          params: {
            threadId: f.deliveryThread,
            turnId: "actual-turn-1",
            item: {
              type: "userMessage",
              id: "provider-item-7",
              clientId: input?.clientUserMessageId,
              content: input?.input,
            },
          },
        },
      });
      await f.sendFrame({ ackStart: true });
      await until(
        () => f.settlements.length > 0,
        "epoch 2 settles a delivery using the seeded event floor",
      );
      expect(f.settlements[0]).toMatchObject({
        delivery_id: "delivery-7",
        outcome: "applied",
      });
      expect(f.pilot.children.get("pilot", 2)?.claimed, f.logs.join("\n")).toBe(
        true,
      );
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

const states: OwnedPilotExecutionState[] = [
  { phase: "open" },
  { phase: "closing", reason: "restart" },
  { phase: "stuck", reason: "restart" },
  { phase: "closed", reason: "restart" },
];
test.each([
  ["open", ["closing", "closing", "stuck", "open"]],
  ["closing", ["closing", "closing", "stuck", "closed"]],
  ["stuck", ["stuck", "stuck", "stuck", "closed"]],
  ["closed", ["closed", "closed", "closed", "closed"]],
] as const)("owned close transitions from %s", (phase, expected) => {
  const state = states.find((state) => state.phase === phase)!;
  expect(
    [
      transitionOwnedPilotExecution(state, {
        phase: "closing",
        reason: "stop",
      }),
      transitionOwnedPilotExecution(state, {
        phase: "closing",
        reason: "restart",
      }),
      transitionOwnedPilotExecution(state, { phase: "stuck" }),
      transitionOwnedPilotExecution(state, { phase: "closed" }),
    ].map((state) => state.phase),
  ).toEqual([...expected]);
});

test(
  "omitting work closes the child and clears its permission card and parked record",
  async () => {
    const f = fixture();
    const turnId = f.appServer.turn(3);
    const threadId = f.appServer.thread;
    try {
      f.initial([item(f.pilotRequest)]);
      await f.runtime.start();
      await until(
        () => f.events.some(({ kind }) => kind === "turn.started"),
        "the owned turn starts",
      );
      f.appServer.send({
        frames: [
          {
            id: "approve-kill",
            method: "item/commandExecution/requestApproval",
            params: {
              threadId,
              turnId,
              itemId: "command-kill",
              command: "pwd",
            },
          },
        ],
      });
      await until(
        () => f.promptPermissions.size === 1,
        "the permission card opens",
      );
      const [rowId] = [...f.promptPermissions.keys()];

      f.workSubscription().onUpdate([]);
      await until(
        () => f.cancelledPermissions.includes(rowId!),
        "the reconcile cancels the permission card",
      );
      await until(
        () => f.pilot.children.get("pilot", 1) === undefined,
        "the reconcile removes the child",
      );
      expect(f.promptPermissions.size).toBe(0);
      expect(f.pilot.parkedRecord("pilot", 1)).toBeUndefined();
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test("the owned execution transition is the only writer of pilot phase", () => {
  const source = readFileSync(
    new URL("./codex-owned-children.ts", import.meta.url),
    "utf8",
  );
  const implementation = source.slice(
    source.indexOf("export class OwnedPilotExecution"),
  );
  expect(implementation.match(/this\.state\s*=/gu)).toHaveLength(1);
  expect(implementation).toContain(
    "this.state = transitionOwnedPilotExecution",
  );
});

test(
  "T33: an owned Claude launch waits for an in-progress account switch",
  async () => {
    const gate = new AccountLifecycleGate();
    const releaseSwitch = await gate.acquireSwitch();
    using acquireResume = spyOn(gate, "acquireResume");
    const f = claudeFixture("match", gate);
    const { runtime } = f.launch("boot");
    const started = runtime.start();
    try {
      await until(
        () => acquireResume.mock.calls.length === 1,
        "Claude reaches the account gate",
      );
      expect(f.launches()).toEqual([]);
      releaseSwitch();
      await started;
      await until(
        () => f.launches().length === 1,
        "Claude starts after the switch",
      );
    } finally {
      releaseSwitch();
      await started.catch(() => {});
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "a failed proof close returns false and the runtime retries it on the deferred wake",
  async () => {
    const f = fixture();
    try {
      await f.runtime.processWorkUpdate([item(f.pilotRequest)]);
      const child = f.pilot.children.get("pilot", 1)!;
      using close = spyOn(child, "close").mockRejectedValue(
        new Error("Process is still exiting"),
      );
      const proof = {
        ...pending(f.pilotRequest),
        state: "start-ambiguous",
        disposal: "needs-proof" as const,
        operationId: f.pilotRequest.operationId,
      };
      expect(
        await proveStoppedRuntime({
          work: proof,
          pilot: f.pilot,
          controlPlane: f.runtime.controlPlane,
        }),
      ).toBe(false);
      close.mockClear();
      await f.runtime.processWorkUpdate([
        { ...item(f.pilotRequest), bindings: [proof] },
      ]);
      expect(close).toHaveBeenCalledTimes(1);
      await until(
        () => close.mock.calls.length > 1,
        "the scheduled proof retry runs",
      );
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test("an empty process lock directory proves a parked move on the current boot", async () => {
  const f = fixture();
  const directory = mkdtempSync(join(tmpdir(), "owned-parked-move-"));
  const boot = "reconciled-boot";
  try {
    await reconcileOwnedWorktreeLocks([], boot, directory);
    const source = {
      ...item(f.pilotRequest, bindingFor(f.pilotRequest, true)),
      moveSource: { moveId: "move", epoch: 1 },
    };
    const [work] = parseWork([source]);
    expect(f.pilot.children.get("pilot", 1)).toBeUndefined();
    expect(f.pilot.registry.get("pilot", 1)).toBeUndefined();
    const reports: unknown[] = [];
    await stopOwnedMoveSource(
      work!,
      f.pilot,
      async (operation, body) => {
        reports.push({ operation, body });
      },
      boot,
    );
    expect(reports).toEqual([
      {
        operation: "move.source-stopped",
        body: {
          v: 1,
          session: "pilot",
          run: 1,
          move_id: "move",
          parked: true,
          boot,
        },
      },
    ]);
  } finally {
    await reconcileOwnedWorktreeLocks([]);
    rmSync(directory, { recursive: true, force: true });
    await f.dispose();
  }
});
