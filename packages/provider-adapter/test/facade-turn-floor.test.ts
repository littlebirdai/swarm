import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import { createProviderAdapter } from "../src";
import {
  fixture,
  installClaudeFixtureHooks,
  runningFrame,
} from "./claude-sdk-fixture";
import { readEvent, requireOpened } from "./provider-fixture";

installClaudeFixtureHooks();

const turnFloor = 40;

async function firstTurn(
  open: (
    client: ReturnType<typeof createProviderAdapter>,
    spec: ReturnType<typeof fixture>["spec"],
  ) => ReturnType<ReturnType<typeof createProviderAdapter>["start"]>,
) {
  const fake = fixture();
  const client = createProviderAdapter(fake.options);
  try {
    const { session } = requireOpened(await open(client, fake.spec));
    const next = readEvent(session);
    fake.frames(runningFrame);
    let event = await next();
    while (event && event.kind !== "turn.started") event = await next();
    await session.close();
    return event?.turn;
  } finally {
    await client.dispose();
  }
}

it.effect(
  "T39 observed: start drops turnFloor, so the first turn numbers from one, not above the floor",
  () =>
    Effect.promise(async () => {
      const turn = await firstTurn((client, spec) =>
        client.start({ ...spec, turnFloor }),
      );
      expect(turn).toBe("claude-sdk:1:1");
    }),
);

it.effect(
  "T39 observed: resume forwards turnFloor, so the first turn numbers above it",
  () =>
    Effect.promise(async () => {
      const turn = await firstTurn((client, spec) =>
        client.resume({
          ...spec,
          checkpoint: crypto.randomUUID(),
          turnFloor,
        }),
      );
      expect(turn).toBe(`claude-sdk:1:${turnFloor + 1}`);
    }),
);
