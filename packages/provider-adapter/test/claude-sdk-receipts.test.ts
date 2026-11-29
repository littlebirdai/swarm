import { expect } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "@codecast/effect-kit/effect/testing";
import type {
  DeliveryReceiptJournal,
  ProviderEvent,
} from "@codecast/provider-contract";
import { waitFor } from "@codecast/test-helpers/waitFor";
import * as Effect from "effect/Effect";
import { createProviderAdapter, type ProviderOwnedSession } from "../src";
import {
  fixture,
  installClaudeFixtureHooks,
  runningFrame,
  steer,
} from "./claude-sdk-fixture";
import { requireOpened } from "./provider-fixture";
import { journalAt } from "./receipt-journal";

installClaudeFixtureHooks();

const noAbort = new AbortController().signal;
const turn = "claude-sdk:1:1";
const receipt = { delivery_id: steer.delivery_id };
const waiting = {
  status: "in-doubt",
  reason: "best-effort",
  code: "no-receipt",
  message: "Claude has not confirmed a journaled user message",
} as const;

const lifecycle = (state: string, command_uuid: string) => ({
  type: "command_lifecycle",
  uuid: `lifecycle-${state}`,
  state,
  command_uuid,
});

function owned(
  run: (
    fake: ReturnType<typeof fixture>,
    open: (
      journal: DeliveryReceiptJournal,
      resume?: { checkpoint: string; inDoubtDeliveryIds: string[] },
    ) => Promise<ProviderOwnedSession>,
  ) => Promise<void>,
) {
  return Effect.promise(async () => {
    const fake = fixture();
    const clients: ReturnType<typeof createProviderAdapter>[] = [];
    try {
      await run(fake, async (receiptJournal, resume) => {
        const client = createProviderAdapter({
          ...fake.options,
          receiptJournal,
        });
        clients.push(client);
        expect(client.provider.capabilities).toContain("receipts");
        const opened = resume
          ? await client.resume({ ...fake.spec, ...resume })
          : await client.start(fake.spec);
        return requireOpened(opened).session;
      });
    } finally {
      for (const client of clients) await client.dispose();
    }
  });
}

async function collect(
  events: AsyncIterator<ProviderEvent>,
  until: (event: ProviderEvent) => boolean,
  seen: ProviderEvent[] = [],
) {
  for (;;) {
    const next = await events.next();
    if (next.done) return seen;
    seen.push(next.value);
    if (until(next.value)) return seen;
  }
}

it.effect("a consumed Claude input commits its receipt before the event", () =>
  owned(async (fake, open) => {
    const journal = journalAt(fake.spec.cwd);
    const committing = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<void>();
    const session = await open({
      ...journal,
      async record(session, checkpoint, record, signal) {
        committing.resolve();
        await commit.promise;
        await journal.record(session, checkpoint, record, signal);
      },
    });
    const events = session.events[Symbol.asyncIterator]();
    expect(await session.steer(steer)).toEqual(waiting);
    await fake.wrote(1);
    const uuid = fake.observed()[0]!.uuid!;
    fake.frames(runningFrame, lifecycle("started", uuid));
    const arrived: ProviderEvent[] = [];
    const reading = collect(
      events,
      (event) => event.kind === "receipt",
      arrived,
    );
    await committing.promise;
    expect(
      await waitFor(
        () => arrived.some(({ kind }) => kind === "message.user"),
        2_000,
        5,
      ),
    ).toBe(true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(arrived.map(({ kind }) => kind)).not.toContain("receipt");
    expect(
      await journal.read(fake.spec.session, session.getCheckpoint(), noAbort),
    ).toEqual([]);
    commit.resolve();
    const seen = await reading;
    expect(seen.map(({ kind }) => kind)).toEqual([
      "turn.started",
      "message.user",
      "receipt",
    ]);
    expect(seen[2]).toMatchObject({ body: receipt, turn });
    expect(
      await journal.read(fake.spec.session, session.getCheckpoint(), noAbort),
    ).toEqual([{ ...receipt, provider_item_id: uuid, turn }]);
    expect(
      await session.steer({ ...steer, expected: { ...steer.expected, turn } }),
    ).toEqual({ status: "duplicate", receipt });
    expect(fake.observed()).toHaveLength(1);
  }),
);

it.effect("a failed journal write leaves the Claude input in doubt", () =>
  owned(async (fake, open) => {
    const session = await open({
      ...journalAt(fake.spec.cwd),
      async record() {
        throw new Error("journal is full");
      },
    });
    const events = session.events[Symbol.asyncIterator]();
    expect(await session.steer(steer)).toEqual(waiting);
    await fake.wrote(1);
    const uuid = fake.observed()[0]!.uuid!;
    fake.frames(runningFrame, lifecycle("started", uuid), fake.eventFrame(0));
    const seen = await collect(events, (event) => event.kind === "context");
    expect(seen.map(({ kind }) => kind)).toEqual([
      "turn.started",
      "message.user",
      "context",
    ]);
    expect(
      await session.steer({ ...steer, expected: { ...steer.expected, turn } }),
    ).toMatchObject({ status: "in-doubt", code: "receipt-pending" });
    expect(fake.observed()).toHaveLength(1);
  }),
);

it.effect(
  "a send that Claude cancels before it starts releases its reservation",
  () =>
    owned(async (fake, open) => {
      const journal = journalAt(fake.spec.cwd);
      const session = await open(journal);
      expect(await session.steer(steer)).toEqual(waiting);
      await fake.wrote(1);
      expect(await session.steer(steer)).toMatchObject({
        status: "in-doubt",
        code: "receipt-pending",
      });
      fake.frames(lifecycle("cancelled", fake.observed()[0]!.uuid!));
      await fake.retained("lifecycle-cancelled");
      expect(await session.steer(steer)).toMatchObject({
        status: "in-doubt",
        code: "delivery-seen",
      });
      expect(
        await journal.read(fake.spec.session, session.getCheckpoint(), noAbort),
      ).toEqual([]);
      expect(fake.observed()).toHaveLength(1);
    }),
);

it.effect("a resumed Claude session replays the in-doubt receipt once", () =>
  owned(async (fake, open) => {
    const checkpoint = crypto.randomUUID();
    const rows = ["older-delivery", steer.delivery_id].map((delivery_id) =>
      JSON.stringify({
        session: fake.spec.session,
        checkpoint,
        record: { delivery_id, provider_item_id: crypto.randomUUID(), turn },
      }),
    );
    await writeFile(
      join(fake.spec.cwd, "delivery-receipts.jsonl"),
      rows.join("\n") + "\n",
    );
    const session = await open(journalAt(fake.spec.cwd), {
      checkpoint,
      inDoubtDeliveryIds: [steer.delivery_id],
    });
    expect(session.recoveredReceipts).toEqual([
      { delivery_id: "older-delivery" },
      receipt,
    ]);
    const events = session.events[Symbol.asyncIterator]();
    fake.frames(fake.eventFrame(0));
    const seen = await collect(events, (event) => event.kind === "context");
    expect(seen).toMatchObject([
      { kind: "receipt", body: receipt, turn: null },
      { kind: "context" },
    ]);
    expect(await session.steer(steer)).toEqual({
      status: "duplicate",
      receipt,
    });
    expect(fake.observed()).toHaveLength(0);
  }),
);

it.effect("an evicted Claude receipt still deduplicates from the journal", () =>
  owned(async (fake, open) => {
    const checkpoint = crypto.randomUUID();
    const rows = Array.from({ length: 129 }, (_, index) =>
      JSON.stringify({
        session: fake.spec.session,
        checkpoint,
        record: {
          delivery_id: `delivery-${index}`,
          provider_item_id: crypto.randomUUID(),
          turn,
        },
      }),
    );
    await writeFile(
      join(fake.spec.cwd, "delivery-receipts.jsonl"),
      rows.join("\n") + "\n",
    );
    const session = await open(journalAt(fake.spec.cwd), {
      checkpoint,
      inDoubtDeliveryIds: [],
    });
    expect(session.recoveredReceipts).toHaveLength(128);
    expect(
      await session.steer({ ...steer, delivery_id: "delivery-0" }),
    ).toEqual({ status: "duplicate", receipt: { delivery_id: "delivery-0" } });
    expect(fake.observed()).toHaveLength(0);
  }),
);

it.effect(
  "a concurrent retry of a Claude delivery is never reported accepted",
  () =>
    owned(async (fake, open) => {
      const journal = journalAt(fake.spec.cwd);
      let finds = 0;
      const release = Promise.withResolvers<void>();
      const session = await open({
        ...journal,
        async find(...args) {
          finds += 1;
          if (finds > 2) await release.promise;
          return journal.find(...args);
        },
      });
      const events = session.events[Symbol.asyncIterator]();
      const first = session.steer(steer);
      const second = session.steer(steer);
      await fake.wrote(1);
      fake.frames(
        runningFrame,
        lifecycle("started", fake.observed()[0]!.uuid!),
      );
      await collect(events, (event) => event.kind === "receipt");
      release.resolve();
      const [winner, retry] = await Promise.all([first, second]);
      expect(["accepted", "in-doubt"]).toContain(winner!.status);
      expect(retry!.status).not.toBe("accepted");
      expect(
        retry!.status === "duplicate" ||
          ("code" in retry! && retry.code === "receipt-pending"),
      ).toBe(true);
      expect(fake.observed()).toHaveLength(1);
    }),
);

for (const frame of ["init", "result"] as const)
  for (const carried of [true, false])
    it.effect(
      `a delivery first attributed on the rotating ${frame} frame keeps its receipt (carried: ${carried})`,
      () =>
        owned(async (fake, open) => {
          const journal = journalAt(fake.spec.cwd);
          let opened: ProviderOwnedSession | undefined;
          opened = await open(
            carried
              ? journal
              : {
                  ...journal,
                  async record(id, checkpoint, record, signal) {
                    if (checkpoint !== opened!.getCheckpoint())
                      throw new Error("journal is full");
                    await journal.record(id, checkpoint, record, signal);
                  },
                },
          );
          const session = opened;
          const previous = session.getCheckpoint();
          const next = crypto.randomUUID();
          const events = session.events[Symbol.asyncIterator]();
          expect(await session.steer(steer)).toEqual(waiting);
          await fake.wrote(1);
          const uuid = fake.observed()[0]!.uuid!;
          const rotating =
            frame === "init"
              ? {
                  type: "system",
                  subtype: "init",
                  uuid: "rotating-init",
                  session_id: next,
                  user_message_uuids: [uuid],
                }
              : {
                  type: "result",
                  subtype: "success",
                  is_error: false,
                  uuid: "rotating-result",
                  session_id: next,
                  user_message_uuids: [uuid],
                };
          fake.frames(
            runningFrame,
            { type: "conversation_reset", uuid: "rotating-reset" },
            rotating,
            { ...fake.eventFrame(0), session_id: next },
          );
          const seen = await collect(
            events,
            (event) =>
              event.kind === "context" &&
              (event.body.data as { model?: string }).model === "model-0",
          );
          const kinds: string[] = seen
            .filter(({ kind }) => kind !== "turn.ended")
            .map((event) =>
              event.kind === "context" &&
              "checkpoint" in (event.body.data as object)
                ? "checkpoint"
                : event.kind,
            );
          expect(kinds).toEqual([
            "turn.started",
            "message.user",
            "receipt",
            ...(carried ? ["checkpoint"] : []),
            "context",
          ]);
          expect(session.getCheckpoint()).toBe(carried ? next : previous);
          const stored = await journal.find(
            fake.spec.session,
            previous,
            steer.delivery_id,
            noAbort,
          );
          expect(stored).toMatchObject({ ...receipt, provider_item_id: uuid });
          expect(
            await journal.find(
              fake.spec.session,
              next,
              steer.delivery_id,
              noAbort,
            ),
          ).toEqual(carried ? stored : undefined);
        }),
    );

it.effect(
  "a retry that wrote nothing before the process stopped is never reported accepted",
  () =>
    owned(async (fake, open) => {
      const journal = journalAt(fake.spec.cwd);
      let finds = 0;
      const release = Promise.withResolvers<void>();
      const session = await open({
        ...journal,
        async find(...args) {
          finds += 1;
          if (finds === 2) {
            await release.promise;
            return undefined;
          }
          return journal.find(...args);
        },
      });
      const events = session.events[Symbol.asyncIterator]();
      const first = session.steer(steer);
      const retry = session.steer(steer);
      await fake.wrote(1);
      fake.frames(
        runningFrame,
        lifecycle("started", fake.observed()[0]!.uuid!),
      );
      await collect(events, (event) => event.kind === "receipt");
      await fake.contract.processExit();
      await collect(events, (event) => event.kind === "session.ended");
      release.resolve();
      expect(["accepted", "in-doubt"]).toContain((await first).status);
      const outcome = await retry;
      expect(outcome.status).not.toBe("accepted");
      expect(outcome.status).not.toBe("duplicate");
      expect(fake.observed()).toHaveLength(1);
    }),
);

it.effect(
  "a /clear after a failed carry carries from the published checkpoint",
  () =>
    owned(async (fake, open) => {
      const journal = journalAt(fake.spec.cwd);
      const first = crypto.randomUUID();
      const second = crypto.randomUUID();
      const session = await open({
        ...journal,
        async record(id, checkpoint, record, signal) {
          if (checkpoint === first) throw new Error("journal is full");
          await journal.record(id, checkpoint, record, signal);
        },
      });
      const previous = session.getCheckpoint();
      const events = session.events[Symbol.asyncIterator]();
      expect(await session.steer(steer)).toEqual(waiting);
      await fake.wrote(1);
      const sentFirst = fake.observed()[0]!.uuid!;
      fake.frames(
        runningFrame,
        lifecycle("started", sentFirst),
        { type: "conversation_reset", uuid: "first-reset" },
        {
          type: "system",
          subtype: "init",
          uuid: "first-init",
          session_id: first,
        },
        {
          type: "result",
          subtype: "success",
          is_error: false,
          uuid: "first-result",
          session_id: first,
          user_message_uuids: [sentFirst],
        },
      );
      await collect(events, (event) => event.kind === "turn.ended");
      expect(session.getCheckpoint()).toBe(previous);
      const later = { ...steer, delivery_id: "after-failed-carry" };
      expect(await session.steer(later)).toEqual(waiting);
      await fake.wrote(2);
      const sentSecond = fake.observed()[1]!.uuid!;
      fake.frames(
        { ...runningFrame, uuid: "second-running", session_id: first },
        {
          type: "command_lifecycle",
          uuid: "second-started",
          state: "started",
          command_uuid: sentSecond,
          session_id: first,
        },
        { type: "conversation_reset", uuid: "second-reset", session_id: first },
        {
          type: "system",
          subtype: "init",
          uuid: "second-init",
          session_id: second,
        },
        {
          type: "result",
          subtype: "success",
          is_error: false,
          uuid: "second-result",
          session_id: second,
          user_message_uuids: [sentSecond],
        },
      );
      await collect(events, (event) => event.kind === "turn.ended");
      expect(session.getCheckpoint()).toBe(second);
      const stored = await journal.find(
        fake.spec.session,
        previous,
        later.delivery_id,
        noAbort,
      );
      expect(stored).toBeDefined();
      expect(
        await journal.find(
          fake.spec.session,
          second,
          later.delivery_id,
          noAbort,
        ),
      ).toEqual(stored);
    }),
);
