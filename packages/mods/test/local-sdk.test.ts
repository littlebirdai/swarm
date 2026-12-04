import { expect, test } from "bun:test";
import { createLocalHalf, type LocalGuestContext } from "../src/local-sdk";

function guest() {
  const calls: { method: string; args: any }[] = [];
  const logs: string[] = [];
  const ctx: LocalGuestContext = {
    log: (...parts) => logs.push(parts.join(" ")),
    codecast: {
      call: async (method, args) => {
        calls.push({ method, args });
        return method === "objects.create" ? { short_id: "bug-1" } : null;
      },
    },
  };
  return { ctx, calls, logs };
}

const INIT = { name: "m", manifest: {}, deviceName: "d" };

test("publishes are held until a tick and then go out one at a time, in order", async () => {
  const { ctx, calls } = guest();
  const half = createLocalHalf((on) =>
    on("local.start", ($: any) => {
      for (let i = 0; i < 5; i++) $.publish(`k${i}`, i);
      $.publish("k0", "last");
    }),
  );
  await half.init(ctx, INIT);
  expect(calls).toEqual([]);
  await half.tick(ctx);
  expect(calls.map((c) => c.args.key)).toEqual(["k0", "k1", "k2", "k3", "k4"]);
  expect(calls[0]).toEqual({
    method: "publish",
    args: { key: "k0", value: "last" },
  });
});

test("init reports the registered hooks, and a local.call hook is told who made the call", async () => {
  const { ctx } = guest();
  const half = createLocalHalf((on) =>
    on("local.call", { method: "whoami" }, (_$: any, e: any) => ({
      caller: e.caller,
      args: e.args,
    })),
  );
  expect(await half.init(ctx, INIT)).toEqual({
    hooks: [{ event: "local.call", matcher: { method: "whoami" } }],
  });
  const caller = { id: "u_ben", name: "Ben", is_author: false };
  expect(
    await half.call(ctx, { method: "whoami", args: { a: 1 }, caller }),
  ).toEqual({ caller, args: { a: 1 } });
  await expect(half.call(ctx, { method: "other", args: null })).rejects.toThrow(
    'the local half answers no call "other"',
  );
});

test("objects, swarm and sh go through the host's codecast call", async () => {
  const { ctx, calls } = guest();
  let made: unknown;
  const half = createLocalHalf((on) =>
    on("local.start", async ($: any) => {
      made = await $.objects.create({ prefix: "bug", title: "T" });
      await $.objects.update("bug-1", { status: "done" });
      await $.cast(["task", "ls"]);
      await $.sh("echo hi", { timeoutMs: 5 });
    }),
  );
  await half.init(ctx, INIT);
  expect(made).toEqual({ short_id: "bug-1" });
  expect(calls).toEqual([
    { method: "objects.create", args: { prefix: "bug", title: "T" } },
    { method: "objects.update", args: { short_id: "bug-1", status: "done" } },
    { method: "cast", args: { argv: ["task", "ls"] } },
    { method: "sh", args: { command: "echo hi", timeoutMs: 5 } },
  ]);
});

test("timers run on the tick once due, and a matched event hook runs", async () => {
  const { ctx, logs } = guest();
  const seen: string[] = [];
  const half = createLocalHalf((on) => {
    on("local.start", ($: any) => {
      $.after(0, () => seen.push("after"));
      $.every(10, () => seen.push("every"));
    });
    on("session.state", { to: "done" }, (_$: any, e: any) => {
      seen.push(`state:${e.id}`);
      throw new Error("boom");
    });
  });
  await half.init(ctx, INIT);
  expect(await half.tick(ctx)).toEqual({ timers: 1 });
  expect(seen).toEqual(["after"]);
  expect(
    await half.event(ctx, {
      event: "session.state",
      payload: { id: "s1", to: "working" },
    }),
  ).toEqual({ ran: 0 });
  expect(
    await half.event(ctx, {
      event: "session.state",
      payload: { id: "s2", to: "done" },
    }),
  ).toEqual({ ran: 1 });
  expect(seen).toEqual(["after", "state:s2"]);
  expect(logs.some((l) => l.includes("session.state: boom"))).toBe(true);
});

test("a module without register fails to start", async () => {
  const { ctx } = guest();
  await expect(createLocalHalf(undefined).init(ctx, INIT)).rejects.toThrow(
    "the local module must export register(on)",
  );
});
