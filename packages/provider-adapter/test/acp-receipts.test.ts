import { expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CanonicalEvent, ProviderEvent } from "@codecast/edge-contract";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import { createProviderAdapter, type AcpOwnedSession } from "../src";
import {
  answer,
  author,
  fixture,
  installAcpFixtureHooks,
  scope,
  steer,
} from "./acp-fixture";
import { journalAt } from "./receipt-journal";

installAcpFixtureHooks();

async function nextCanonical(
  iterator: AsyncIterator<ProviderEvent, undefined>,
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

        const first = await session.steer({
          ...steer,
          delivery_id: "acp-del-1",
        });
        expect(first.status).toBe("in-doubt");
        await fake.waitObserved((items) => items.length === 1);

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
        );
        expect(saved?.delivery_id).toBe("acp-del-1");

        const retry = await session.steer({
          ...steer,
          delivery_id: "acp-del-1",
        });
        expect(retry).toEqual({
          status: "duplicate",
          receipt: { delivery_id: "acp-del-1" },
        });
        expect(fake.observed().length).toBe(1);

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
        );
        expect(saved).toBeUndefined();

        const retry = await opened.session.steer({
          ...steer,
          delivery_id: "acp-del-fail",
        });
        expect(retry.status).toBe("in-doubt");
        await fake.waitObserved((items) => items.length === 2);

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
    await journal.record(scope.session, "fake-acp-session", {
      delivery_id: "acp-del-prev",
      provider_item_id: "1:1:user",
      turn: "1:1",
    });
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
        inDoubtDeliveryIds: ["acp-del-prev"],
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

        await opened.session.answer({
          ...answer,
          by: author,
        });
        expect(opened.session.getPendingPrompts?.()).toEqual([]);

        await iterator.return?.();
        await opened.session.close();
      } finally {
        await adapter.dispose();
        await fake.client.dispose();
      }
    }),
);
