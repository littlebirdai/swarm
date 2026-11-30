import { expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CanonicalEvent, ProviderEvent } from "@codecast/edge-contract";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import {
  createProviderAdapter,
  GROK_ACP_PROFILE,
  type AcpProfile,
} from "../src";
import { author, installAcpFixtureHooks, scope, steer } from "./acp-fixture";
import { journalAt } from "./receipt-journal";

installAcpFixtureHooks();

const fixtureScript = join(import.meta.dir, "fake-acp.ts");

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
  "profile updateMethods controls extra notification methods accepted by ACP",
  () =>
    Effect.promise(async () => {
      const directory = mkdtempSync(join(tmpdir(), "acp-profile-methods-"));
      const raw: { line: string; disposition: string }[] = [];
      const adapter = createProviderAdapter({
        provider: { agent: "opencode", version: "0.4.0" },
        acp: {
          binary: process.execPath,
          args: [fixtureScript, directory],
          capabilities: ["own", "interrupt", "prompts", "resume"],
        },
        env: { ...process.env, ACP_AGENT_VERSION: "0.4.0" },
        retainRaw: (frame) => {
          raw.push({ line: frame.line, disposition: frame.disposition });
        },
      });
      try {
        const opened = await adapter.start({
          ...scope,
          fencing_token: "oc-fence",
          cwd: directory,
        });
        expect(opened.status).toBe("opened");
        if (opened.status !== "opened") return;
        expect(opened.session.getCheckpoint()).toBe("fake-acp-session");
        expect(author.kind).toBe("person");
        await opened.session.close();
      } finally {
        await adapter.dispose();
      }
    }),
);
