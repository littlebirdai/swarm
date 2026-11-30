import { expect, spyOn, test } from "bun:test";
import type { ClaimGrant } from "@codecast/edge-client";
import type { ProviderOwnedSession } from "@codecast/provider-adapter";
import { until } from "../../../../tests/codex-driver-parity/peers.js";
import { fixture, item } from "./codex-owned-pilot-fixture.js";
import { createLazyOwnedPromptPump } from "./codex-pilot-settings.js";
import {
  isPromptStateEvent,
  startOwnedPromptPump,
  type OwnedPromptPilotNode,
} from "./owned-prompt-pump.js";

function makeChild(options: {
  conversationId: string;
  run: number;
  fencingToken: string;
  openPrompts: string[];
}) {
  const answers: unknown[] = [];
  let closed = false;
  const claim: ClaimGrant = {
    v: 1,
    status: "granted",
    session: options.conversationId,
    run: options.run,
    fencing_token: options.fencingToken,
    lease_ms: 60_000,
    last_pane_instance: 0,
    last_event_seq: 1,
  };
  const session = {
    mode: "own",
    getCheckpoint: () => `cp-${options.run}`,
    getUnknownPayloadCount: () => 0,
    getPendingPrompts: () =>
      options.openPrompts.map((id) => ({ id, turn: "turn-1" })),
    recoveredReceipts: [],
    events: {
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: true as const, value: undefined }),
        return: async () => ({ done: true as const, value: undefined }),
      }),
    },
    steer: async () => ({ status: "closed" as const }),
    interrupt: async () => ({ status: "closed" as const }),
    answer: async (request: unknown) => {
      answers.push(request);
      return { status: "applied" as const };
    },
    close: async () => ({ status: "closed" as const }),
  } as unknown as ProviderOwnedSession;

  const node: OwnedPromptPilotNode = {
    conversationId: options.conversationId,
    children: { values: () => [][Symbol.iterator]() },
    promptState: () => (closed ? undefined : { claim, session }),
    edgeOptions: () => undefined,
  };
  return {
    node,
    answers,
    close() {
      closed = true;
    },
  };
}

test("startOwnedPromptPump routes prompt answers by (conversationId, run) and detects cancellation events", async () => {
  const run1 = makeChild({
    conversationId: "conv-1",
    run: 1,
    fencingToken: "fence-1",
    openPrompts: ["prompt-old"],
  });
  const run2 = makeChild({
    conversationId: "conv-1",
    run: 2,
    fencingToken: "fence-2",
    openPrompts: ["prompt-new"],
  });
  const root: OwnedPromptPilotNode = {
    conversationId: undefined,
    children: {
      values: () => [run1.node, run2.node][Symbol.iterator](),
    },
    promptState: () => undefined,
    edgeOptions: () => ({
      siteUrl: "https://pump.invalid",
      bearer: "token-1",
      log: () => {},
    }),
  };

  const results: unknown[] = [];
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
            command_id: "cmd-run-2",
            name: "prompt_answer",
            claim: {
              session: "conv-1",
              run: 2,
              fencing_token: "fence-2",
            },
            expected: {
              kind: "prompt",
              run: 2,
              prompt_id: "prompt-new",
            },
            args: {
              by: { kind: "person", id: "owner" },
              answer: { behavior: "allow" },
            },
          });
        }
        if (operation === "commands.result") {
          results.push(body);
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
    expect(root.promptListener).toBeDefined();
    await pump.drainOnce();
    await until(
      () => results.length === 1 && run2.answers.length === 1,
      "prompt answer applied and settled",
    );
    expect(run1.answers).toEqual([]);
    expect(run2.answers).toEqual([
      {
        expected: {
          run: 2,
          fencing_token: "fence-2",
          prompt_id: "prompt-new",
        },
        by: { kind: "person", id: "owner" },
        answer: { behavior: "allow" },
      },
    ]);
    expect(results).toEqual([
      expect.objectContaining({
        command_id: "cmd-run-2",
        outcome: "completed",
      }),
    ]);
    expect(
      isPromptStateEvent({
        v: 1,
        session: "conv-1",
        run: 2,
        seq: 5,
        at: 1,
        source: "provider",
        turn: "turn-1",
        kind: "context",
        body: { data: { cancelled_prompt_id: "prompt-new" } },
      }),
    ).toBe(true);
    expect(
      isPromptStateEvent({
        v: 1,
        session: "conv-1",
        run: 2,
        seq: 6,
        at: 1,
        source: "provider",
        turn: "turn-1",
        kind: "context",
        body: { data: { status: { type: "idle" } } },
      }),
    ).toBe(false);
  } finally {
    await pump.close();
    expect(root.promptListener).toBeUndefined();
    network.mockRestore();
  }
});

test("lazy prompt pump polls commands.next when a prompt is already open before import resolves", async () => {
  const child = makeChild({
    conversationId: "conv-preopen",
    run: 1,
    fencingToken: "fence-preopen",
    openPrompts: ["prompt-already-open"],
  });
  const root: OwnedPromptPilotNode = {
    conversationId: undefined,
    children: {
      values: () => [child.node][Symbol.iterator](),
    },
    promptState: () => undefined,
    edgeOptions: () => ({
      siteUrl: "https://pump.invalid",
      bearer: "token-preopen",
      log: () => {},
    }),
  };

  let polls = 0;
  const network = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const operation = new URL(String(input)).pathname.split("/").at(-1);
        if (operation === "commands.next") {
          polls += 1;
          return Response.json({ v: 1, status: "empty" });
        }
        return new Response(null, { status: 404 });
      },
      { preconnect: fetch.preconnect },
    ),
  );

  const pump = createLazyOwnedPromptPump({
    pilot: root,
    machine: "machine-1",
    boot: "boot-1",
    fallbackPollMs: 30,
    onLog: () => {},
  });
  try {
    pump.start();
    await until(
      () => polls >= 2,
      "lazy prompt pump polls commands.next for pre-opened prompt",
    );
    expect(root.promptListener).toBeDefined();
    expect(polls).toBeGreaterThanOrEqual(2);
  } finally {
    await pump.close();
    network.mockRestore();
  }
});

test("claimAndRead notifies promptListener after prompt recovery on restart", async () => {
  const f = fixture("receipt-before-reply");
  try {
    f.initial([item(f.pilotRequest)]);
    await f.runtime.start();

    let notified = 0;
    const { work } = await f.restart("actual-turn-1", undefined, (resumed) => {
      resumed.promptListener = () => {
        notified += 1;
      };
    });
    expect(work.conversationId).toBe("pilot");
    expect(notified).toBeGreaterThanOrEqual(1);
  } finally {
    await f.dispose();
  }
});
