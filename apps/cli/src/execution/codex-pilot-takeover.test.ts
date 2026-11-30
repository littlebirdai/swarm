import { expect, test } from "bun:test";
import type { ReadyBinding } from "@codecast/agent-clients/executionBinding";
import type { ClaimGrant } from "@codecast/edge-client";
import type {
  DeliveryReceiptRecord,
  OwnedSession,
} from "@codecast/provider-contract";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "../../../../tests/codex-driver-parity/peers.js";
import { CodexPilotDelivery } from "./codex-pilot-delivery.js";
import type { ExecutionCoordinator } from "./coordinator.js";
import { fixture, item } from "./codex-owned-pilot-fixture.js";
import { FileExecutionOperationJournal } from "./local-journal.js";

test("acknowledges a takeover fence via takeover.ack and keeps draining without failing the pilot", async () => {
  const f = fixture("receipt-before-reply");
  try {
    f.initial([item(f.pilotRequest)]);
    await f.runtime.start();
    const { onUpdate } = f.workSubscription();

    f.enqueue(1);
    const first = f.runtime.processWorkUpdate([
      {
        ...item(f.pilotRequest, f.ready(f.pilotRequest)),
        nextDeliverySequence: 1,
      },
    ]);
    await until(
      () => f.deliveryRequests().length === 1,
      "Codex receives initial turn",
    );
    const call = f.deliveryRequests()[0]!;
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
            id: "provider-item-1",
            clientId: call.params?.clientUserMessageId,
            content: call.params?.input,
          },
        },
      },
    });
    await f.sendFrame({ ackStart: true });
    await first;

    f.setPermitReadStatus("takeover_fence");
    onUpdate([
      {
        ...item(f.pilotRequest, f.ready(f.pilotRequest)),
        nextDeliverySequence: 2,
      },
    ]);
    await f.runtime.processWorkUpdate([]);

    expect(f.actions).toContain("edge:takeover.ack");
    expect(f.logs.join("\n")).not.toContain(
      "cannot acknowledge a takeover fence",
    );
    expect(f.pilot!.ownsThread(f.deliveryThread)).toBe(true);
  } finally {
    await f.dispose();
  }
});

test("takeover fence while a steer attempt is started settles the steer first, records takeover.ack, and drains later deliveries", async () => {
  const directory = mkdtempSync(join(tmpdir(), "codex-takeover-steer-"));
  const journal = new FileExecutionOperationJournal(directory);
  const ops: string[] = [];
  let steerSettled = false;
  let takeoverAcked = false;
  let nextSettled = false;

  const claim: ClaimGrant = {
    v: 1,
    status: "granted",
    session: "conv-takeover",
    run: 1,
    fencing_token: "fence-1",
    lease_ms: 60_000,
    last_pane_instance: 0,
    last_event_seq: 1,
  };
  const binding = {
    conversationId: "conv-takeover",
    epoch: 1,
    runtimeId: "thread-1",
    handle: "owned-codex:thread-1",
    actualAgent: "codex",
    requestedAgent: "codex",
    transport: "app-server",
    ownerDeviceId: "device-1",
    daemonBootId: "boot-1",
    operationId: "op-1",
    appliedConfigurationRevision: 1,
    protocolVersion: 1,
    capabilities: [],
  } as unknown as ReadyBinding;

  const receipts = new Map<string, DeliveryReceiptRecord>();
  const steerPermit = {
    v: 1,
    status: "permit",
    session: claim.session,
    run: claim.run,
    fencing_token: claim.fencing_token,
    delivery_id: "steer-1",
    attempt_id: "attempt-steer-1",
    seq: 2,
    intent: "steer",
    sender: { kind: "person", id: "teammate" },
    state: "new",
    expected: { kind: "turn", turn: "turn-1" },
    baton_token: 1,
    input: [{ type: "text", text: "steer text" }],
  } as const;
  const followUpPermit = {
    v: 1,
    status: "permit",
    session: claim.session,
    run: claim.run,
    fencing_token: claim.fencing_token,
    delivery_id: "steer-2",
    attempt_id: "attempt-steer-2",
    seq: 3,
    intent: "steer",
    sender: { kind: "person", id: "owner" },
    state: "new",
    expected: { kind: "turn", turn: "turn-1" },
    baton_token: 2,
    input: [{ type: "text", text: "owner steer after takeover" }],
  } as const;

  let permitStep = 0;
  let failFirstSteerSettle = true;
  const fetchEdge = async (operation: string, request: object) => {
    ops.push(operation);
    const body = request as Record<string, unknown>;
    if (operation === "permits.next") {
      permitStep += 1;
      if (permitStep === 1) return Response.json(steerPermit);
      if (!takeoverAcked) {
        return Response.json({
          v: 1,
          status: "takeover_fence",
          session: claim.session,
          run: claim.run,
          fencing_token: claim.fencing_token,
          fence_id: "fence-takeover-1",
          turn: "turn-1",
          baton_token: 1,
          new_baton_token: 2,
        });
      }
      if (!nextSettled) return Response.json(followUpPermit);
      return Response.json({ v: 1, status: "empty" });
    }
    if (operation === "delivery.start") {
      const permit =
        body.attempt_id === steerPermit.attempt_id
          ? steerPermit
          : followUpPermit;
      return Response.json({ ...permit, status: "started" });
    }
    if (operation === "delivery.settle") {
      if (body.delivery_id === "steer-1" && failFirstSteerSettle) {
        failFirstSteerSettle = false;
        return Response.json({
          v: 1,
          status: "error",
          code: "unavailable",
          retryable: true,
        });
      }
      if (body.delivery_id === "steer-1" && body.outcome === "applied") {
        steerSettled = true;
      }
      if (body.delivery_id === "steer-2" && body.outcome === "applied") {
        nextSettled = true;
      }
      return Response.json({ v: 1, status: "recorded" });
    }
    if (operation === "takeover.ack") {
      if (!steerSettled) {
        return Response.json({ v: 1, status: "stale" });
      }
      takeoverAcked = true;
      return Response.json({ v: 1, status: "recorded" });
    }
    throw new Error(`Unexpected edge operation: ${operation}`);
  };

  let delivery!: CodexPilotDelivery;
  const session = {
    mode: "own",
    getCheckpoint: () => "thread-1",
    recoveredReceipts: [],
    events: {
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: true as const, value: undefined }),
        return: async () => ({ done: true as const, value: undefined }),
      }),
    },
    steer: async (req) => {
      const receipt: DeliveryReceiptRecord = {
        delivery_id: req.delivery_id,
        provider_item_id: `item-${req.delivery_id}`,
        turn: "turn-1",
      };
      receipts.set(req.delivery_id, receipt);
      await delivery.observe(
        {
          v: 1,
          session: claim.session,
          run: 1,
          seq: 2,
          at: Date.now(),
          source: "provider",
          turn: "turn-1",
          kind: "receipt",
          body: receipt,
        },
        session,
        new AbortController().signal,
      );
      return { status: "accepted", receipt };
    },
    interrupt: async () => ({ status: "applied" }),
    answer: async () => ({ status: "applied" }),
    close: async () => ({ status: "closed" }),
  } as OwnedSession;

  const coordinator = {
    getActiveDelivery: () => undefined,
    reconcileOwnedDelivery: async () => undefined,
    runDeliveryOperation: async () => undefined,
  } as unknown as ExecutionCoordinator;

  delivery = new CodexPilotDelivery(fetchEdge, () => {});
  delivery.receiptJournal = {
    read: async () => [...receipts.values()],
    find: async (_s, _c, id) => receipts.get(id),
    record: async (_s, _c, receipt) => {
      receipts.set(receipt.delivery_id, receipt);
    },
    forget: async (_s, _c, id) => {
      receipts.delete(id);
    },
  };
  delivery.steerJournal = journal.steerJournal;

  try {
    await delivery.observe(
      {
        v: 1,
        session: claim.session,
        run: 1,
        seq: 1,
        at: Date.now(),
        source: "provider",
        turn: "turn-1",
        kind: "turn.started",
        body: {},
      },
      session,
      new AbortController().signal,
    );

    const firstDrain = await delivery.drain(
      binding,
      coordinator,
      session,
      claim,
      async (text) => text,
      new AbortController().signal,
      true,
    );
    expect(firstDrain).toBe(false);
    expect(steerSettled).toBe(false);

    const secondDrain = await delivery.drain(
      binding,
      coordinator,
      session,
      claim,
      async (text) => text,
      new AbortController().signal,
      true,
    );
    expect(secondDrain).toBe(true);
    expect(steerSettled).toBe(true);
    expect(takeoverAcked).toBe(true);
    expect(nextSettled).toBe(true);
    expect(ops.indexOf("takeover.ack")).toBeGreaterThan(
      ops.indexOf("delivery.settle"),
    );
  } finally {
    await delivery.clearImages();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("reopen through claimAndRead and nextPermit preserves journaled steer receipts when takeover_fence is at the head", async () => {
  const f = fixture("receipt-before-reply");
  const journal = new FileExecutionOperationJournal(f.journalDirectory);
  const signal = new AbortController().signal;
  try {
    f.initial([item(f.pilotRequest)]);
    await f.runtime.start();
    const binding = f.ready(f.pilotRequest);

    await journal.steerJournal.save(
      { session: binding.conversationId, run: binding.epoch },
      {
        fences: [],
        handovers: [
          {
            v: 1,
            session: binding.conversationId,
            run: binding.epoch,
            fencing_token: "renewed-lease",
            delivery_id: "delivery-in-flight-steer",
            attempt_id: "attempt-in-flight-steer",
            seq: 1,
            intent: "steer",
            sender: { kind: "person", id: "user-1" },
            expected: {
              kind: "turn",
              turn: "actual-turn-1",
            },
            baton_token: null,
          },
        ],
      },
      signal,
    );
    await journal.deliveryReceipts.record(
      binding.conversationId,
      f.deliveryThread,
      {
        delivery_id: "delivery-in-flight-steer",
        provider_item_id: "provider-item-steer",
        turn: "actual-turn-1",
      },
      signal,
    );
    await journal.deliveryReceipts.record(
      binding.conversationId,
      f.deliveryThread,
      {
        delivery_id: "delivery-stale-old",
        provider_item_id: "provider-item-old",
        turn: "turn-0",
      },
      signal,
    );

    f.setPermitReadStatus("takeover_fence");
    const { restarted, work } = await f.restart("actual-turn-1");
    await until(
      () =>
        f.events.some(
          (event) =>
            event.kind === "turn.started" && event.turn === "actual-turn-1",
        ),
      "reopen replays active turn",
    );
    await restarted.processWorkUpdate([{ ...work, nextDeliverySequence: 2 }]);

    expect(
      await journal.deliveryReceipts.find(
        binding.conversationId,
        f.deliveryThread,
        "delivery-stale-old",
        signal,
      ),
    ).toBeUndefined();
    expect(f.actions).toContain("edge:delivery.settle");
    expect(f.actions).toContain("edge:takeover.ack");
    expect(f.actions.indexOf("edge:takeover.ack")).toBeGreaterThan(
      f.actions.indexOf("edge:delivery.settle"),
    );
  } finally {
    await f.dispose();
  }
});
