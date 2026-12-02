import { expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import { requireOpened } from "./provider-fixture";
import { fixture, installAcpFixtureHooks } from "./acp-fixture";

installAcpFixtureHooks();

it.effect("an ACP start selects a model the agent offers", () =>
  Effect.promise(async () => {
    const fake = fixture({ ACP_MODELS: "grok-4,grok-code" });
    const { session } = requireOpened(
      await fake.client.start({ ...fake.spec, options: { model: "grok-4" } }),
    );
    expect(
      JSON.parse(readFileSync(join(fake.directory, "set-model"), "utf8")),
    ).toEqual({ sessionId: session.getCheckpoint(), modelId: "grok-4" });
    await session.close();
  }),
);

it.effect("an ACP start skips a model the agent does not offer", () =>
  Effect.promise(async () => {
    const fake = fixture({ ACP_MODELS: "grok-code" });
    const { session } = requireOpened(
      await fake.client.start({ ...fake.spec, options: { model: "grok-4" } }),
    );
    expect(existsSync(join(fake.directory, "set-model"))).toBe(false);
    await session.close();
  }),
);
