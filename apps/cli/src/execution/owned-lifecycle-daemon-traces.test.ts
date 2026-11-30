import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClaimGrant } from "@codecast/edge-client";
import type { ProviderOwnedSession } from "@codecast/provider-adapter";
import { until } from "../../../../tests/codex-driver-parity/peers.js";
import { AccountLifecycleGate } from "../accountLifecycleGate.js";
import type {
  CommandOutcome,
  DaemonCommandDeps,
} from "../daemon-commands/dependencies.js";
import { switchAccount } from "../daemon-commands/switch-account.js";
import {
  memoryParkingTarget,
  parkingMemoryRoots,
  sampleParkingMemory,
  underPressure,
} from "../memory-parking.js";
import {
  decideSourceRestart,
  SOURCE_RESTART_SPACING_MS,
  SOURCE_SETTLE_MS,
} from "../sourceRestart.js";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { strictStub } from "../test-helpers/strictStub.js";
import { claudeFixture } from "./claude-owned-fixture.js";
import { fixture, item, pending } from "./codex-owned-pilot-fixture.js";
import { daemonSteerJournal } from "./daemon-steer-journal.js";
import {
  startOwnedPromptPump,
  type OwnedPromptPilotNode,
} from "./owned-prompt-pump.js";

const testTimeoutMs = 20_000;

function grant(run: number, lastEventSeq: number) {
  return Response.json({
    v: 1,
    status: "granted",
    session: "pilot",
    run,
    fencing_token: "edge-lease",
    lease_ms: 60_000,
    last_pane_instance: 0,
    last_event_seq: lastEventSeq,
  });
}

async function startedEpochOne() {
  const f = fixture("receipt");
  f.initial([item(f.pilotRequest)]);
  await f.runtime.start();
  await until(
    () => f.pilot.getProcessIds().length === 1,
    "the epoch 1 owned child starts",
  );
  f.successor.requiredCapabilities = f.pilotRequest.requiredCapabilities;
  return f;
}

const epochTwoOnly = (f: Awaited<ReturnType<typeof startedEpochOne>>) => ({
  conversationId: "pilot",
  currentEpoch: 2,
  bindings: [pending(f.successor)],
});

test(
  "T31 observed: a feed that moves to epoch 2 launches the epoch 2 provider while the epoch 1 child is still open and alive",
  async () => {
    const f = await startedEpochOne();
    try {
      const epochOne = f.pilot.children.get("pilot", 1)!;
      const [epochOnePid] = epochOne.getProcessIds();
      f.claimResponses.push(grant(2, 0));
      const paused = f.pauseNextPermitRead();

      f.workSubscription().onUpdate([epochTwoOnly(f)]);
      await paused.started;

      const epochTwo = f.pilot.children.get("pilot", 2);
      expect(epochTwo).toBeDefined();
      expect(f.pilot.children.get("pilot", 1)).toBe(epochOne);
      expect(epochOne.closed).toBe(false);
      expect(f.pilot.getProcessIds()).toContain(epochOnePid!);
      expect(f.pilot.getProcessIds()).toHaveLength(2);
      expect(() => process.kill(epochOnePid!, 0)).not.toThrow();

      paused.release();
      await until(
        () => f.pilot.children.get("pilot", 1) === undefined,
        "reconcile closes the epoch 1 child after processing",
      );
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "T40 observed: an epoch 2 reopen whose claim already has events parks with a failure and leaves the head message undelivered until a new wake",
  async () => {
    const f = await startedEpochOne();
    try {
      f.claimResponses.push(grant(2, 4));
      f.enqueue(7);
      f.queue[0] = { ...f.queue[0]!, run: 2 };
      const work = epochTwoOnly(f);

      await f.runtime.processWorkUpdate([work]);

      expect(
        f.logs.some((line) =>
          line.includes("Fresh owned Codex binding already has events"),
        ),
      ).toBe(true);
      expect(f.pilot.children.get("pilot", 2)).toBeUndefined();
      expect(f.pilot.parkedRecord("pilot", 2)).toMatchObject({
        epoch: 2,
        failures: 1,
      });
      expect(f.settlements).toEqual([]);
      expect(f.queue.map((permit) => permit.delivery_id)).toEqual([
        "delivery-7",
      ]);

      const claims = () =>
        f.actions.filter((action) => action === "edge:claim").length;
      const claimsAfterFailure = claims();
      await f.runtime.processWorkUpdate([work]);
      expect(claims()).toBe(claimsAfterFailure);
      expect(f.settlements).toEqual([]);

      await f.runtime.processWorkUpdate([{ ...work, resumeGeneration: 1 }]);
      expect(claims()).toBe(claimsAfterFailure + 1);
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test("T32 observed: memory pressure made only of owned processes has no parkable session", async () => {
  const owned = {
    ownsThread: (id: string) => id === "owned-thread",
    getProcessIds: () => [30, 40],
  };
  const roots = [
    ...parkingMemoryRoots(new Map([["owned-thread", { pid: 30 }]]), owned),
  ];
  expect(roots.map(([sessionId]) => sessionId)).toEqual([null, null, null]);

  const memory = await sampleParkingMemory(
    100 * 1024,
    roots,
    () => {},
    async () => "30 1 60\n40 1 50",
  );
  expect(underPressure(memory)).toBe(true);
  expect(memoryParkingTarget(memory)).toBeGreaterThan(0);
  expect([...(memory?.rssBySession ?? [])]).toEqual([]);
});

function switchDeps(gate: AccountLifecycleGate) {
  const calls: string[] = [];
  const deps = strictStub<DaemonCommandDeps>("switchAccount", {
    FLEET_REREAD_WAIT_MS: 0,
    SWITCH_CONTINUE_SPACING_MS: 20000,
    accountLifecycleGate: gate,
    log: () => {},
    killConversationBackends: async (conversationId) => {
      calls.push(`kill:${conversationId}`);
      return { result: "killed" };
    },
    pacedAccountRevive: null,
    syncServiceRef: strictStub<
      NonNullable<DaemonCommandDeps["syncServiceRef"]>
    >("syncService", {
      enqueueUserMessage: async (conversationId, content) => {
        calls.push(`enqueue:${conversationId}:${content}`);
        return null as never;
      },
    }),
  });
  return { deps, calls };
}

test("T33 observed: switch_account kills an owned conversation's backends and enqueues continue, with no stop or restart-generation dependency", async () => {
  const { deps, calls } = switchDeps(new AccountLifecycleGate());
  const outcome: CommandOutcome = {};

  await switchAccount(
    deps,
    outcome,
    "command-1",
    undefined,
    [],
    ["owned-conversation"],
    { "owned-conversation": "owned-thread" },
    true,
    {},
  );

  expect(calls).toEqual([
    "kill:owned-conversation",
    "enqueue:owned-conversation:continue",
  ]);
  expect(JSON.parse(outcome.result!)).toEqual({
    switched: null,
    killed: 1,
    continued: 1,
  });
});

test(
  "T33 observed: an owned Claude launch proceeds while an account switch holds the gate that blocks a Claude resume",
  async () => {
    const gate = new AccountLifecycleGate();
    const releaseSwitch = await gate.acquireSwitch();
    let resumed = false;
    const resume = gate.acquireResume("claude").then((release) => {
      resumed = true;
      return release;
    });
    const f = claudeFixture();
    try {
      const { runtime } = f.launch("boot");
      await runtime.start();
      await pollUntil(() => f.launches().length === 1, "owned Claude launches");
      expect(resumed).toBe(false);
    } finally {
      releaseSwitch();
      (await resume)();
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test("T34 observed: decideSourceRestart restarts on settle, spacing and load alone, with no input for owned active turns", () => {
  const now = 10 * SOURCE_RESTART_SPACING_MS;
  const decision = decideSourceRestart(
    {
      bootId: "build-old",
      pendingId: "build-new",
      pendingSince: now - SOURCE_SETTLE_MS,
      lastRestartAt: now - SOURCE_RESTART_SPACING_MS,
    },
    "build-new",
    now,
  );
  expect(decision.restart).toBe(true);
  expect(decideSourceRestart.length).toBe(3);
});

function promptNode(conversationId: string, run: number) {
  const answers: unknown[] = [];
  let stopOnInspect = false;
  let stopping = false;
  const claim: ClaimGrant = {
    v: 1,
    status: "granted",
    session: conversationId,
    run,
    fencing_token: `fence-${run}`,
    lease_ms: 60_000,
    last_pane_instance: 0,
    last_event_seq: 1,
  };
  const session = strictStub<ProviderOwnedSession>("owned session", {
    getPendingPrompts: () => {
      if (stopOnInspect) stopping = true;
      return [{ id: "prompt-1", turn: "turn-1" }];
    },
    answer: async (request) => {
      answers.push(request);
      return { status: "applied" };
    },
  });
  const node: OwnedPromptPilotNode = {
    conversationId,
    children: { values: () => [][Symbol.iterator]() },
    promptState: () => (stopping ? undefined : { claim, session }),
    edgeOptions: () => undefined,
  };
  return {
    node,
    answers,
    stop() {
      stopping = true;
    },
    stopAfterInspect() {
      stopOnInspect = true;
    },
  };
}

async function answerPrompt(
  prepare: (child: ReturnType<typeof promptNode>) => void,
) {
  const child = promptNode("conv-stopping", 1);
  const root: OwnedPromptPilotNode = {
    conversationId: undefined,
    children: { values: () => [child.node][Symbol.iterator]() },
    promptState: () => undefined,
    edgeOptions: () => ({
      siteUrl: "https://pump.invalid",
      bearer: "token",
      log: () => {},
    }),
  };
  const results: Record<string, unknown>[] = [];
  let served = false;
  const network = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (
        input: Parameters<typeof fetch>[0],
        init: Parameters<typeof fetch>[1],
      ) => {
        const operation = new URL(String(input)).pathname.split("/").at(-1);
        const body = JSON.parse(String(init?.body));
        if (operation === "commands.next") {
          if (served) return Response.json({ v: 1, status: "empty" });
          served = true;
          return Response.json({
            v: 1,
            status: "command",
            command_id: "cmd-stopping",
            name: "prompt_answer",
            claim: {
              session: "conv-stopping",
              run: 1,
              fencing_token: "fence-1",
            },
            expected: { kind: "prompt", run: 1, prompt_id: "prompt-1" },
            args: {
              by: { kind: "person", id: "owner" },
              answer: { behavior: "allow" },
            },
          });
        }
        if (operation === "commands.result") {
          results.push(structuredClone(body));
          return Response.json({ v: 1, status: "recorded" });
        }
        return new Response(null, { status: 404 });
      },
      { preconnect: fetch.preconnect },
    ),
  );
  const pump = startOwnedPromptPump({
    pilot: root,
    machine: "machine-1",
    boot: "boot-1",
  })!;
  try {
    prepare(child);
    await pump.drainOnce();
    await until(() => results.length === 1, "the command result is posted");
    return { results, answers: child.answers };
  } finally {
    await pump.close();
    network.mockRestore();
  }
}

test("T41 observed: a prompt answer for a pilot that stopped before inspection is reported stale and never applied", async () => {
  const { results, answers } = await answerPrompt((child) => child.stop());
  expect(answers).toEqual([]);
  expect(results).toEqual([
    expect.objectContaining({
      command_id: "cmd-stopping",
      outcome: "stale",
      observed: { kind: "prompt", run: null, prompt_id: null },
    }),
  ]);
});

test("T41 observed: a prompt answer for a pilot that stops between inspection and answer reaches the closed branch and is never applied", async () => {
  const { results, answers } = await answerPrompt((child) =>
    child.stopAfterInspect(),
  );
  expect(answers).toEqual([]);
  expect(results).toEqual([
    expect.objectContaining({
      command_id: "cmd-stopping",
      outcome: "stale",
      observed: { kind: "prompt", run: null, prompt_id: null },
    }),
  ]);
});

test(
  "T42 observed: a work feed without the conversation closes the owned child and cancels its open permission card, and the conversation keeps a ParkRecord",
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

      await f.runtime.processWorkUpdate([]);
      expect(f.pilot.children.get("pilot", 1)?.closed).toBe(false);
      expect(f.cancelledPermissions).toEqual([]);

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
      expect(f.pilot.parkedRecord("pilot", 1)).toMatchObject({
        conversationId: "pilot",
        epoch: 1,
      });
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test("T38 observed: the daemon steer journal is one file per session and run, so run 2 starts empty while the run 1 file and its fence remain", async () => {
  const directory = mkdtempSync(join(tmpdir(), "steer-journal-trace-"));
  try {
    const journal = daemonSteerJournal(directory);
    const signal = new AbortController().signal;
    const fence = {
      v: 1 as const,
      status: "takeover_fence" as const,
      session: "conv-steer",
      run: 1,
      fencing_token: "lease-1",
      fence_id: "fence-1",
      turn: "turn-1",
      baton_token: null,
      new_baton_token: 1,
    };
    await journal.save(
      { session: "conv-steer", run: 1 },
      { fences: [fence], handovers: [] },
      signal,
    );

    expect(
      await journal.load({ session: "conv-steer", run: 2 }, signal),
    ).toBeUndefined();
    expect(
      await journal.load({ session: "conv-steer", run: 1 }, signal),
    ).toEqual({ fences: [fence], handovers: [] });
    const files = readdirSync(directory);
    expect(files).toHaveLength(1);
    expect(files[0]).toEndWith(".1.steer");
    expect(existsSync(join(directory, files[0]!))).toBe(true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
