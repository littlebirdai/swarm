import { expect, test } from "bun:test";
import { createGuestRealm, type GuestRealmOptions } from "../src/isolation";

function options(
  overrides: Partial<GuestRealmOptions> = {},
): GuestRealmOptions {
  return {
    kinds: ["action"],
    methods: ["read"],
    ctxData: {},
    clock: () => 1,
    cpuBudgetMs: 1_000,
    turnBudgetMs: 1_000,
    maxMemoryBytes: 8 * 1024 * 1024,
    call: () => new Promise(() => {}),
    log: () => {},
    ...overrides,
  };
}

test("dispose frees a capability call that never settled", async () => {
  const realm = await createGuestRealm(options());
  expect(
    realm.load(`extension.action("go", (ctx) => ctx.read("tasks"))`),
  ).toEqual({ ok: true });
  const outcome = realm.invoke("action", "go", "null");
  await Bun.sleep(10);
  expect(() => realm.dispose()).not.toThrow();
  expect(await outcome).toEqual({
    type: "error",
    message: "Guest realm closed",
  });
});

test("a reply larger than the guest heap halts the realm as out of memory", async () => {
  const halts: string[] = [];
  const realm = await createGuestRealm(
    options({
      maxMemoryBytes: 1024 * 1024,
      call: async () => JSON.stringify("x".repeat(4 * 1024 * 1024)),
      onHalt: (kind) => halts.push(kind),
    }),
  );
  expect(
    realm.load(`extension.action("go", (ctx) => ctx.read("tasks"))`),
  ).toEqual({ ok: true });
  const started = performance.now();
  expect(await realm.invoke("action", "go", "null")).toEqual({
    type: "memory",
  });
  expect(performance.now() - started).toBeLessThan(500);
  expect(halts).toEqual(["memory"]);
  expect(await realm.invoke("action", "go", "null")).toEqual({
    type: "memory",
  });
  expect(() => realm.dispose()).not.toThrow();
});

test("a spin after an awaited call is a timeout, not a handler error", async () => {
  const halts: string[] = [];
  const realm = await createGuestRealm(
    options({
      cpuBudgetMs: 50,
      turnBudgetMs: 50,
      call: async () => "[]",
      onHalt: (kind) => halts.push(kind),
    }),
  );
  realm.load(
    `extension.action("go", async (ctx) => { await ctx.read("tasks"); for (;;) {} })`,
  );
  expect(await realm.invoke("action", "go", "null")).toEqual({
    type: "timeout",
  });
  expect(halts).toEqual(["timeout"]);
  expect(() => realm.dispose()).not.toThrow();
});
