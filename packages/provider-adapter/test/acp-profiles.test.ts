import { expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CanonicalEvent } from "@codecast/edge-contract";
import type { ProviderEventIterator } from "@codecast/provider-contract";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import {
  createProviderAdapter,
  GROK_ACP_PROFILE,
  type AcpProfile,
} from "../src";
import { fixture, installAcpFixtureHooks, scope, steer } from "./acp-fixture";
import { journalAt } from "./receipt-journal";

installAcpFixtureHooks();

const fixtureScript = join(import.meta.dir, "fake-acp.ts");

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
  "Grok profile offers receipts only when a receipt journal is supplied",
  () =>
    Effect.sync(() => {
      const directory = mkdtempSync(join(tmpdir(), "acp-profile-grok-"));
      const withoutJournal = createProviderAdapter({
        provider: { agent: "grok", version: "1.0.13" },
        retainRaw: () => {},
      });
      const withJournal = createProviderAdapter({
        provider: { agent: "grok", version: "1.0.13" },
        receiptJournal: journalAt(directory),
        retainRaw: () => {},
      });
      expect(GROK_ACP_PROFILE.binary).toBe("grok");
      expect(GROK_ACP_PROFILE.args).toEqual(["agent", "stdio"]);
      expect(withoutJournal.provider.capabilities).toEqual([
        "own",
        "interrupt",
        "prompts",
        "resume",
      ]);
      expect(withJournal.provider.capabilities).toEqual([
        "own",
        "interrupt",
        "prompts",
        "resume",
        "receipts",
      ]);
    }),
);

it.effect("Gemini plugs into the shared ACP adapter with a small profile", () =>
  Effect.promise(async () => {
    const directory = mkdtempSync(join(tmpdir(), "acp-profile-gemini-"));
    const profile: AcpProfile = {
      provider: { agent: "gemini", version: "0.9.0" },
      binary: process.execPath,
      args: [fixtureScript, directory],
      capabilities: ["own", "interrupt", "prompts", "resume"],
    };
    const adapter = createProviderAdapter({
      provider: { agent: "gemini", version: "0.9.0" },
      acp: profile,
      env: { ...process.env, ACP_AGENT_VERSION: "0.9.0" },
      receiptJournal: journalAt(directory),
      retainRaw: () => {},
    });
    try {
      expect(adapter.provider.capabilities).toEqual([
        "own",
        "interrupt",
        "prompts",
        "resume",
        "receipts",
      ]);
      const opened = await adapter.start({
        ...scope,
        fencing_token: "gemini-fence",
        cwd: directory,
      });
      expect(opened.status).toBe("opened");
      if (opened.status !== "opened") return;
      const iterator = opened.session.events[Symbol.asyncIterator]();
      const outcome = await opened.session.steer({
        ...steer,
        expected: { run: scope.run, fencing_token: "gemini-fence", turn: null },
        delivery_id: "gemini-del-1",
      });
      expect(outcome.status).toBe("in-doubt");
      const started = await nextCanonical(
        iterator,
        (event) => event.kind === "turn.started",
      );
      expect(started.turn).toBe("1:1");
      await iterator.return?.();
      await opened.session.close();
    } finally {
      await adapter.dispose();
    }
  }),
);

it.effect(
  "OpenCode profile without resume refuses resume and omits resume capability",
  () =>
    Effect.promise(async () => {
      const directory = mkdtempSync(join(tmpdir(), "acp-profile-opencode-"));
      const profile: AcpProfile = {
        provider: { agent: "opencode", version: "0.4.0" },
        binary: process.execPath,
        args: [fixtureScript, directory],
        capabilities: ["own", "interrupt", "prompts"],
      };
      const adapter = createProviderAdapter({
        provider: { agent: "opencode", version: "0.4.0" },
        acp: profile,
        env: { ...process.env, ACP_AGENT_VERSION: "0.4.0" },
        retainRaw: () => {},
      });
      try {
        expect(adapter.provider.capabilities).toEqual([
          "own",
          "interrupt",
          "prompts",
        ]);
        const resumed = await adapter.resume({
          ...scope,
          run: 2,
          fencing_token: "oc-fence",
          cwd: directory,
          checkpoint: "fake-acp-session",
          inDoubtDeliveryIds: [],
        });
        expect(resumed).toEqual({
          status: "unsupported",
          requires: "resume",
        });
      } finally {
        await adapter.dispose();
      }
    }),
);

it.effect(
  "decodes custom update methods and counts unknown payloads within a turn",
  () =>
    Effect.promise(async () => {
      const fake = fixture({ ACP_AGENT_VERSION: "0.4.0" });
      const provider = { agent: "opencode", version: "0.4.0" };
      const adapter = createProviderAdapter({
        ...fake.options,
        provider,
        acp: {
          provider,
          binary: process.execPath,
          args: [fixtureScript, fake.directory],
          capabilities: ["own"],
          updateMethods: ["opencode/session/update"],
        },
      });
      try {
        const opened = await adapter.start(fake.spec);
        if (opened.status !== "opened") throw new Error(JSON.stringify(opened));
        const session = opened.session;
        const iterator = session.events[Symbol.asyncIterator]();
        expect(await session.steer(steer)).toMatchObject({
          status: "in-doubt",
          reason: "best-effort",
        });
        await fake.waitObserved((items) => items.length > 0);
        const before = session.getUnknownPayloadCount();
        const update = {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "custom update" },
        };
        await fake.wrote(
          {
            frames: [
              {
                method: "other/session/update",
                params: { sessionId: session.getCheckpoint(), update },
              },
              {
                method: "session/update",
                params: {
                  sessionId: session.getCheckpoint(),
                  update: { sessionUpdate: "future_payload" },
                },
              },
              {
                method: "opencode/session/update",
                params: { sessionId: session.getCheckpoint(), update },
              },
            ],
            complete: true,
          },
          false,
        );
        const message = await nextCanonical(
          iterator,
          (event) => event.kind === "message.assistant",
        );
        expect(message).toMatchObject({
          turn: "1:1",
          body: { text: "custom update" },
        });
        expect(session.getUnknownPayloadCount() - before).toBe(2);
        await iterator.return?.();
      } finally {
        await adapter.dispose();
        await fake.client.dispose();
      }
    }),
);

it.effect("unknown and mismatched profiles offer no capabilities", () =>
  Effect.promise(async () => {
    const fake = fixture();
    const options = [
      { provider: { agent: "unknown", version: "1.0.13" } },
      { provider: { agent: "grok", version: "0.0.1" } },
      {
        provider: { agent: "grok", version: "1.0.13" },
        acp: {
          ...GROK_ACP_PROFILE,
          provider: { agent: "gemini", version: "1.0.13" },
        },
      },
    ];
    try {
      for (const provider of options) {
        const adapter = createProviderAdapter({
          ...fake.options,
          ...provider,
          receiptJournal: journalAt(fake.directory),
        });
        try {
          expect(adapter.provider.capabilities).toEqual([]);
          expect(await adapter.start(fake.spec)).toEqual({
            status: "unsupported",
            requires: "own",
          });
        } finally {
          await adapter.dispose();
        }
      }
    } finally {
      await fake.client.dispose();
    }
  }),
);

it.effect("a profile without own cannot offer receipts", () =>
  Effect.sync(() => {
    const fake = fixture();
    const adapter = createProviderAdapter({
      ...fake.options,
      acp: { ...GROK_ACP_PROFILE, capabilities: ["prompts", "receipts"] },
      receiptJournal: journalAt(fake.directory),
    });
    expect(adapter.provider.capabilities).toEqual(["prompts"]);
  }),
);
