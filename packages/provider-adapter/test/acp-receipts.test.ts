import { expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CanonicalEvent } from "@codecast/edge-contract";
import type { ProviderEventIterator } from "@codecast/provider-contract";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import { createProviderAdapter, type AcpOwnedSession } from "../src";
import {
  answer,
  author,
  fixture,
  installAcpFixtureHooks,
  interrupt,
  scope,
  steer,
} from "./acp-fixture";
import { journalAt } from "./receipt-journal";

installAcpFixtureHooks();

const journalSignal = new AbortController().signal;

async function nextCanonical(
  iterator: ProviderEventIterator,
  predicate: (event: CanonicalEvent) => boolean,
): Promise<CanonicalEvent> {
  for (;;) {
    const next = await iterator.next();
    if (next.done) throw new Error("ACP event stream ended early");
    if (next.value.kind !== "message.delta" && predicate(next.value))
      return next.value;
  }
}

it.effect(
  "records a durable receipt on agent confirmation and suppresses duplicate retries",
  () =>
    Effect.promise(async () => {
      const fake = fixture();
      const journal = journalAt(fake.directory);
      const adapter = createProviderAdapter({
        ...fake.options,
        receiptJournal: journal,
      });
      try {
        const opened = await adapter.start(fake.spec);
        expect(opened.status).toBe("opened");
        if (opened.status !== "opened") return;
        const session: AcpOwnedSession = opened.session;
        const iterator = session.events[Symbol.asyncIterator]();

        const delivery = { ...steer, delivery_id: "acp-del-1" };
        const concurrent = await Promise.all([
          session.steer(delivery),
          session.steer(delivery),
        ]);
        expect(concurrent).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              status: "in-doubt",
              reason: "best-effort",
            }),
            expect.objectContaining({
              status: "in-doubt",
              code: "receipt-pending",
            }),
          ]),
        );
        await fake.waitObserved((items) => items.length > 0);
        expect(
          await session.steer({
            ...steer,
            expected: { ...steer.expected, turn: "1:1" },
            delivery_id: "another-delivery",
          }),
        ).toEqual({ status: "unsupported", requires: "steer-mid-turn" });

        await fake.wrote({
          frames: [
            {
              method: "session/update",
              params: {
                sessionId: session.getCheckpoint(),
                update: {
                  sessionUpdate: "user_message_chunk",
                  content: { type: "text", text: "list the files here" },
                },
              },
            },
            {
              method: "session/update",
              params: {
                sessionId: session.getCheckpoint(),
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "done" },
                },
              },
            },
          ],
          complete: true,
        });

        const receipt = await nextCanonical(
          iterator,
          (event) => event.kind === "receipt",
        );
        expect(receipt.kind).toBe("receipt");
        if (receipt.kind === "receipt")
          expect(receipt.body.delivery_id).toBe("acp-del-1");

        await nextCanonical(iterator, (event) => event.kind === "turn.ended");

        const saved = await journal.find(
          fake.spec.session,
          session.getCheckpoint(),
          "acp-del-1",
          journalSignal,
        );
        expect(saved?.delivery_id).toBe("acp-del-1");

        const retry = await session.steer({
          ...steer,
          input: [],
          delivery_id: "acp-del-1",
        });
        expect(retry).toEqual({
          status: "duplicate",
          receipt: { delivery_id: "acp-del-1" },
        });
        expect(fake.observed()).toHaveLength(1);
        expect(
          await journal.find(
            fake.spec.session,
            session.getCheckpoint(),
            "another-delivery",
            journalSignal,
          ),
        ).toBeUndefined();

        await iterator.return?.();
        await session.close();
      } finally {
        await adapter.dispose();
        await fake.client.dispose();
      }
    }),
);

it.effect(
  "records a durable receipt on agent_message_chunk when no user_message_chunk arrives",
  () =>
    Effect.promise(async () => {
      const fake = fixture();
      const journal = journalAt(fake.directory);
      const adapter = createProviderAdapter({
        ...fake.options,
        receiptJournal: journal,
      });
      try {
        const opened = await adapter.start(fake.spec);
        expect(opened.status).toBe("opened");
        if (opened.status !== "opened") return;
        const iterator = opened.session.events[Symbol.asyncIterator]();

        await opened.session.steer({
          ...steer,
          delivery_id: "acp-del-no-echo",
        });
        await fake.waitObserved((items) => items.length === 1);

        await fake.wrote({
          frames: [
            {
              method: "session/update",
              params: {
                sessionId: opened.session.getCheckpoint(),
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "hello" },
                },
              },
            },
          ],
          complete: true,
        });

        const receipt = await nextCanonical(
          iterator,
          (event) => event.kind === "receipt",
        );
        expect(receipt.kind).toBe("receipt");
        if (receipt.kind === "receipt")
          expect(receipt.body.delivery_id).toBe("acp-del-no-echo");

        await iterator.return?.();
        await opened.session.close();
      } finally {
        await adapter.dispose();
        await fake.client.dispose();
      }
    }),
);

it.effect(
  "releases the receipt reservation when session/prompt fails with an RPC error",
  () =>
    Effect.promise(async () => {
      const fake = fixture();
      const journal = journalAt(fake.directory);
      const adapter = createProviderAdapter({
        ...fake.options,
        receiptJournal: journal,
      });
      try {
        const opened = await adapter.start(fake.spec);
        expect(opened.status).toBe("opened");
        if (opened.status !== "opened") return;
        const iterator = opened.session.events[Symbol.asyncIterator]();

        await opened.session.steer({
          ...steer,
          delivery_id: "acp-del-fail",
        });
        await fake.waitObserved((items) => items.length === 1);
        await fake.wrote({ promptError: "quota exceeded" });

        await nextCanonical(iterator, (event) => event.kind === "turn.ended");
        const saved = await journal.find(
          fake.spec.session,
          opened.session.getCheckpoint(),
          "acp-del-fail",
          journalSignal,
        );
        expect(saved).toBeUndefined();

        const retry = await opened.session.steer({
          ...steer,
          delivery_id: "acp-del-fail",
        });
        expect(retry).toMatchObject({
          status: "in-doubt",
          reason: "best-effort",
        });
        await fake.waitObserved((items) => items.length >= 2);

        await iterator.return?.();
        await opened.session.close();
      } finally {
        await adapter.dispose();
        await fake.client.dispose();
      }
    }),
);

it.effect("recovers and replays in-doubt receipts on session/load resume", () =>
  Effect.promise(async () => {
    const directory = mkdtempSync(join(tmpdir(), "acp-receipt-resume-"));
    const journal = journalAt(directory);
    await journal.record(
      scope.session,
      "fake-acp-session",
      {
        delivery_id: "acp-del-prev",
        provider_item_id: "1:1:user",
        turn: "1:1",
      },
      journalSignal,
    );
    const fake = fixture();
    const adapter = createProviderAdapter({
      ...fake.options,
      receiptJournal: journal,
    });
    try {
      const resumed = await adapter.resume({
        ...fake.spec,
        run: 2,
        checkpoint: "fake-acp-session",
        inDoubtDeliveryIds: ["acp-del-prev", "unconfirmed"],
      });
      expect(resumed.status).toBe("opened");
      if (resumed.status !== "opened") return;
      expect(resumed.session.recoveredReceipts).toEqual([
        { delivery_id: "acp-del-prev" },
      ]);
      const iterator = resumed.session.events[Symbol.asyncIterator]();
      const replayed = await nextCanonical(
        iterator,
        (event) => event.kind === "receipt",
      );
      expect(replayed.kind).toBe("receipt");
      if (replayed.kind === "receipt")
        expect(replayed.body.delivery_id).toBe("acp-del-prev");
      const expected = { ...steer.expected, run: 2 };
      expect(
        await resumed.session.steer({
          ...steer,
          expected,
          delivery_id: "acp-del-prev",
        }),
      ).toEqual({
        status: "duplicate",
        receipt: { delivery_id: "acp-del-prev" },
      });
      expect(
        await resumed.session.steer({
          ...steer,
          expected,
          delivery_id: "unconfirmed",
        }),
      ).toMatchObject({
        status: "in-doubt",
        code: "receipt-pending",
      });
      expect(fake.observed()).toEqual([]);
      await iterator.return?.();
      await resumed.session.close();
    } finally {
      await adapter.dispose();
      await fake.client.dispose();
    }
  }),
);

it.effect(
  "tracks open permission prompts through getPendingPrompts until answered",
  () =>
    Effect.promise(async () => {
      const fake = fixture();
      const adapter = createProviderAdapter({
        ...fake.options,
        receiptJournal: journalAt(fake.directory),
      });
      try {
        const opened = await adapter.start(fake.spec);
        expect(opened.status).toBe("opened");
        if (opened.status !== "opened") return;
        const iterator = opened.session.events[Symbol.asyncIterator]();

        await opened.session.steer({ ...steer, delivery_id: "acp-del-prompt" });
        await fake.waitObserved((items) => items.length === 1);
        await fake.wrote({
          frame: {
            id: "permission",
            method: "session/request_permission",
            params: {
              sessionId: opened.session.getCheckpoint(),
              toolCall: { toolCallId: "tool-1", title: "Run shell" },
              options: [
                { optionId: "allow", name: "Allow", kind: "allow_once" },
                { optionId: "deny", name: "Deny", kind: "reject_once" },
                { optionId: "always", name: "Always", kind: "allow_always" },
              ],
            },
          },
        });

        await nextCanonical(
          iterator,
          (event) => event.kind === "prompt.opened",
        );
        expect(opened.session.getPendingPrompts?.()).toEqual([
          { id: answer.expected.prompt_id, turn: "1:1" },
        ]);

        const session = opened.session;
        const unknownAnswer = {
          ...answer,
          expected: { ...answer.expected, prompt_id: "unknown-id" },
        };
        expect(await session.answer(unknownAnswer)).toMatchObject({
          status: "stale",
        });
        expect(session.getPendingPrompts?.()).toEqual([
          { id: answer.expected.prompt_id, turn: "1:1" },
        ]);

        const denied = {
          ...answer,
          by: author,
          answer: { type: "option", option_id: "always" },
        };
        expect(await session.answer(denied)).toMatchObject({
          status: "in-doubt",
        });
        await fake.waitObserved((items) => items.length >= 2);
        expect(fake.observed().at(-1)?.message.result).toEqual({
          outcome: { outcome: "selected", optionId: "deny" },
        });
        expect(
          await nextCanonical(
            iterator,
            (event) => event.kind === "prompt.settled",
          ),
        ).toMatchObject({
          body: { answer: { type: "deny" } },
        });
        expect(await session.answer(answer)).toMatchObject({ status: "stale" });
        expect(session.getPendingPrompts?.()).toEqual([]);

        await iterator.return?.();
        await opened.session.close();
      } finally {
        await adapter.dispose();
        await fake.client.dispose();
      }
    }),
);

for (const ending of [
  "cancel",
  "close",
  "exit",
  "malformed response",
] as const) {
  it.effect(`an unconfirmed turn with ${ending} never earns a receipt`, () =>
    Effect.promise(async () => {
      const fake = fixture({ ACP_HOLD_CANCEL: "1" });
      const journal = journalAt(fake.directory);
      const adapter = createProviderAdapter({
        ...fake.options,
        receiptJournal: journal,
      });
      try {
        const opened = await adapter.start(fake.spec);
        if (opened.status !== "opened") throw new Error(JSON.stringify(opened));
        const session = opened.session;
        const checkpoint = session.getCheckpoint();
        const events = session.events[Symbol.asyncIterator]();
        const pid = session.getProcessId!();
        expect(pid).toBeDefined();
        await session.steer(steer);
        await fake.waitObserved((items) => items.length > 0);
        await fake.wrote({
          frame: {
            id: "permission",
            method: "session/request_permission",
            params: {
              sessionId: checkpoint,
              options: [{ optionId: "allow", kind: "allow_once" }],
            },
          },
        });
        expect(session.getPendingPrompts?.()).toHaveLength(1);

        if (ending === "cancel") {
          await session.interrupt(interrupt);
          expect(
            await session.steer({
              ...steer,
              expected: interrupt.expected,
              delivery_id: "next",
            }),
          ).toEqual({ status: "unsupported", requires: "steer-mid-turn" });
          expect(session.getPendingPrompts?.()).toEqual([]);
          await fake.wrote(
            {
              frames: [
                {
                  method: "session/update",
                  params: {
                    sessionId: checkpoint,
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "late" },
                    },
                  },
                },
              ],
              complete: true,
            },
            false,
          );
          await nextCanonical(events, (event) => event.kind === "turn.ended");
          expect(await session.steer(steer)).toMatchObject({
            status: "in-doubt",
            code: "receipt-pending",
          });
        } else if (ending === "exit") {
          await fake.contract.processExit();
          await nextCanonical(
            events,
            (event) => event.kind === "session.ended",
          );
          expect(await session.steer(steer)).toEqual({ status: "closed" });
        } else if (ending === "close") {
          const closing = session.close();
          expect(await session.steer(steer)).toEqual({ status: "closed" });
          expect(await closing).toEqual({ status: "closed" });
        } else {
          await fake.wrote({ complete: "malformed" });
          await nextCanonical(events, (event) => event.kind === "turn.ended");
          expect(await session.steer(steer)).toMatchObject({
            status: "in-doubt",
            code: "receipt-pending",
          });
          expect(session.getUnknownPayloadCount()).toBeGreaterThan(0);
        }

        expect(session.getPendingPrompts?.()).toEqual([]);
        expect(
          await journal.find(
            fake.spec.session,
            checkpoint,
            steer.delivery_id,
            journalSignal,
          ),
        ).toBeUndefined();
        expect(await session.close()).toEqual({ status: "closed" });
        expect(session.processGone?.()).toBe(true);
        await events.return?.();
      } finally {
        await adapter.dispose();
        await fake.client.dispose();
      }
    }),
  );
}

it.effect(
  "a late reply confirms delivery after an uncertain prompt write",
  () =>
    Effect.promise(async () => {
      const fake = fixture();
      const journal = journalAt(fake.directory);
      fake.interceptWrite((data, write) => {
        const written = write(data);
        if (
          typeof data !== "string" ||
          !data.includes('"method":"session/prompt"')
        )
          return written;
        return Promise.resolve(written).then(() => {
          throw new Error("late sink failure");
        });
      });
      const adapter = createProviderAdapter({
        ...fake.options,
        receiptJournal: journal,
      });
      try {
        const opened = await adapter.start(fake.spec);
        if (opened.status !== "opened") throw new Error(JSON.stringify(opened));
        const session = opened.session;
        expect(await session.steer(steer)).toMatchObject({
          status: "in-doubt",
          reason: "unknown",
          code: "write-failed",
        });
        await fake.waitObserved((items) => items.length > 0);
        await fake.wrote({ complete: true });
        const events = session.events[Symbol.asyncIterator]();
        expect(await events.next()).toMatchObject({
          value: { kind: "turn.started" },
        });
        const receipt = { delivery_id: steer.delivery_id };
        expect(await events.next()).toMatchObject({
          value: { kind: "receipt", body: receipt },
        });
        expect(await events.next()).toMatchObject({
          value: { kind: "turn.ended" },
        });
        const checkpoint = session.getCheckpoint();
        expect(
          await journal.find(
            fake.spec.session,
            checkpoint,
            steer.delivery_id,
            journalSignal,
          ),
        ).toMatchObject(receipt);
        const duplicate = { status: "duplicate", receipt } as const;
        expect(await session.steer(steer)).toEqual(duplicate);
        await session.close();

        const run = fake.spec.run + 1;
        const resumed = await adapter.resume({
          ...fake.spec,
          run,
          checkpoint,
          inDoubtDeliveryIds: [steer.delivery_id],
        });
        if (resumed.status !== "opened")
          throw new Error(JSON.stringify(resumed));
        expect(resumed.session.recoveredReceipts).toContainEqual(receipt);
        expect(
          await resumed.session.events[Symbol.asyncIterator]().next(),
        ).toMatchObject({
          value: { kind: "receipt", body: receipt },
        });
        expect(
          await resumed.session.steer({
            ...steer,
            expected: { ...steer.expected, run },
          }),
        ).toEqual(duplicate);
        expect(fake.observed().map(({ action }) => action)).toEqual(["steer"]);
      } finally {
        await adapter.dispose();
      }
    }),
);

it.effect(
  "a steer rechecks for a committed duplicate after its journal lookup",
  () =>
    Effect.promise(async () => {
      const fake = fixture();
      const journal = journalAt(fake.directory);
      const readStarted = Promise.withResolvers<void>();
      const releaseRead = Promise.withResolvers<void>();
      let holdFirstRead = true;
      const adapter = createProviderAdapter({
        ...fake.options,
        receiptJournal: {
          ...journal,
          async find(...args) {
            const hold = holdFirstRead;
            holdFirstRead = false;
            const result = await journal.find(...args);
            if (hold) {
              readStarted.resolve();
              await releaseRead.promise;
            }
            return result;
          },
        },
      });
      try {
        const opened = await adapter.start(fake.spec);
        if (opened.status !== "opened") throw new Error(JSON.stringify(opened));
        const session = opened.session;
        const delayed = session.steer({ ...steer, input: [] });
        await readStarted.promise;
        await session.steer(steer);
        await fake.waitObserved((items) => items.length > 0);
        await fake.wrote({ complete: true });
        await nextCanonical(
          session.events[Symbol.asyncIterator](),
          (event) => event.kind === "turn.ended",
        );
        releaseRead.resolve();
        expect(await delayed).toEqual({
          status: "duplicate",
          receipt: { delivery_id: steer.delivery_id },
        });
        expect(fake.observed().map(({ action }) => action)).toEqual(["steer"]);
      } finally {
        releaseRead.resolve();
        await adapter.dispose();
      }
    }),
);
