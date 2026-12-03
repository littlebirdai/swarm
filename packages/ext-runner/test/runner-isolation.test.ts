import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import {
  checkNet,
  ExtRunner,
  GrantSet,
  sandboxSpawnSpec,
  type EntryKind,
  type RunnerFetch,
  type RunnerHostAdapters,
  type RunRequest,
} from "../src/effect";
import { ExtRunnerError, startExtRunner } from "../src/index";
import { runSandboxed } from "../src/sandbox";
import { makeWorkerPool } from "../src/worker-pool";
import {
  NOW,
  publicLookup,
  recordingFetch,
  request,
  run,
  SLOW,
} from "./runner-fixtures";

const ESCAPE_PROBE = `
  const probe = (error) => {
    const seen = [];
    for (const step of [
      () => error.constructor.constructor("return typeof process")(),
      () => error.constructor.constructor("return typeof Bun")(),
      () => Object.getPrototypeOf(error).constructor.constructor("return typeof fetch")(),
    ]) {
      try { seen.push(String(step())); } catch (inner) { seen.push("refused"); }
    }
    return seen.join(",");
  };`;

for (const [label, call] of [
  ["ctx.log", `ctx.log("x")`],
  ["ctx.read", `ctx.read("tasks")`],
] as const) {
  it.effect(
    `a stack overflow inside ${label} gives the guest no host object`,
    () =>
      Effect.gen(function* () {
        const result = yield* run(
          request({
            source: `${ESCAPE_PROBE}
              extension.action("go", (ctx) => {
                const found = [];
                const dive = (depth) => {
                  try { dive(depth + 1); } catch (overflow) {
                    if (found.length < 3) {
                      found.push(probe(overflow));
                      try { ${call}; } catch (hostError) { found.push(probe(hostError)); }
                    }
                  }
                };
                dive(0);
                return found;
              });`,
            grants: ["read:tasks"],
            caller: { read: ["tasks"], write: [] },
          }),
          { read: async () => [] },
        );
        expect(result.phase).toBe("completed");
        const found = result.value as string[];
        expect(found.length).toBeGreaterThan(0);
        for (const entry of found)
          expect(entry).toBe("refused,refused,refused");
      }),
    SLOW,
  );
}

it.effect(
  "handlers see only standard built-ins, no code generation, and the host clock",
  () =>
    Effect.gen(function* () {
      const result = yield* run(
        request({
          source: `extension.action("go", async (ctx) => {
            const names = ["process", "fetch", "Bun", "require", "setTimeout", "performance", "Intl", "WebAssembly",
              "ShadowRealm", "Temporal", "eval", "Function", "SharedArrayBuffer", "Atomics", "WeakRef", "FinalizationRegistry", "InternalError"];
            const types = names.map((name) => typeof globalThis[name]);
            const attempts = [
              () => (function () {}).constructor("return 1")(),
              () => (async function () {}).constructor("return 1")(),
              () => (function* () {}).constructor("return 1")(),
              () => ctx.read.constructor.constructor("return typeof process")(),
            ].map((attempt) => { try { return String(attempt()); } catch { return "refused"; } });
            let imported = "blocked";
            try { await import("node:fs"); imported = "escaped"; } catch {}
            return { types, attempts, imported, now: Date.now(), date: new Date().getTime(), viaProto: new Date(0).constructor.now(), ctxNow: ctx.now };
          })`,
        }),
      );
      expect(result.phase).toBe("completed");
      expect(result.value).toEqual({
        types: Array(17).fill("undefined"),
        attempts: Array(4).fill("refused"),
        imported: "blocked",
        now: NOW,
        date: NOW,
        viaProto: NOW,
        ctxNow: NOW,
      });
    }),
  SLOW,
);

for (const [label, source] of [
  [
    "a top-level throw with a looping toString",
    `throw { toString() { for (;;) {} }, get message() { for (;;) {} } };`,
  ],
  [
    "a handler throw with a looping toString",
    `extension.action("go", () => { throw { toString() { for (;;) {} } }; });`,
  ],
] as const) {
  it.effect(
    `${label} cannot spend host time`,
    () =>
      Effect.gen(function* () {
        const started = performance.now();
        const result = yield* run(
          request({
            source,
            limits: { cpuTimeoutMs: 50, wallTimeoutMs: 2_000 },
          }),
        );
        expect(["failed", "timed_out"]).toContain(result.phase);
        expect(performance.now() - started).toBeLessThan(500);
      }),
    SLOW,
  );
}

it.effect(
  "a call that is not awaited does not pause the CPU budget",
  () =>
    Effect.gen(function* () {
      const started = performance.now();
      const result = yield* run(
        request({
          source: `extension.action("go", (ctx) => { ctx.read("tasks"); for (;;) {} })`,
          grants: ["read:tasks"],
          caller: { read: ["tasks"], write: [] },
          limits: { cpuTimeoutMs: 50, wallTimeoutMs: 2_000 },
        }),
        { read: () => new Promise(() => {}) },
      );
      expect(result.phase).toBe("timed_out");
      expect(performance.now() - started).toBeLessThan(500);
    }),
  SLOW,
);

it.effect(
  "inherited names are not handlers",
  () =>
    Effect.gen(function* () {
      for (const name of [
        "toString",
        "constructor",
        "__proto__",
        "hasOwnProperty",
      ]) {
        const result = yield* run(
          request({
            source: `extension.action("go", () => 1);`,
            entry: { kind: "action", name },
          }),
        );
        expect(result.phase).toBe("failed");
        expect(result.reason).toBe(`No action handler named ${name}`);
      }
    }),
  SLOW,
);

test("before: node:vm lets any host-realm error that reaches the guest climb to process", () => {
  const context = createContext(Object.create(null));
  const run = runInContext(
    `(function (hostLog) {
      try { hostLog(); } catch (hostError) {
        return typeof hostError.constructor.constructor("return process")();
      }
      return "none";
    })`,
    context,
  ) as (log: (text?: string) => void) => string;
  expect(run((text) => void text!.length)).toBe("object");
});

const LINEAR = ["net:https://api.linear.app"];
const FETCH_SOURCE = (url: string, init = "{}") =>
  `extension.action("go", (ctx) => ctx.net.fetch(${JSON.stringify(url)}, ${init}))`;

it.effect(
  "outbound requests use manual redirects and refuse 3xx answers",
  () =>
    Effect.gen(function* () {
      const seen: string[] = [];
      const fetch: RunnerFetch = async (_url, init) => {
        seen.push(init.redirect);
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/" },
        });
      };
      const result = yield* run(
        request({
          source: FETCH_SOURCE("https://api.linear.app/x"),
          grants: LINEAR,
        }),
        { fetch },
      );
      expect(seen).toEqual(["manual"]);
      expect(result.phase).toBe("failed");
      expect(result.reason).toContain("Redirect responses are refused");
    }),
  SLOW,
);

it.effect(
  "an allowed name that resolves to an internal address is refused before fetch",
  () =>
    Effect.gen(function* () {
      for (const address of [
        "169.254.169.254",
        "127.0.0.1",
        "10.0.0.5",
        "::1",
      ]) {
        const fake = recordingFetch();
        const result = yield* run(
          request({
            source: FETCH_SOURCE("https://api.linear.app/x"),
            grants: LINEAR,
          }),
          { fetch: fake.fetch, lookup: async () => ["93.184.216.34", address] },
        );
        expect(result.phase).toBe("failed");
        expect(result.reason).toContain("Refused api.linear.app");
        expect(fake.calls).toEqual([]);
      }
      const fake = recordingFetch();
      const unresolved = yield* run(
        request({
          source: FETCH_SOURCE("https://api.linear.app/x"),
          grants: LINEAR,
        }),
        {
          fetch: fake.fetch,
          lookup: async () => {
            throw new Error("NXDOMAIN");
          },
        },
      );
      expect(unresolved.reason).toContain("Could not resolve");
      expect(fake.calls).toEqual([]);
    }),
  SLOW,
);

it.effect(
  "a response body over the cap is cancelled while it streams",
  () =>
    Effect.gen(function* () {
      let pulled = 0;
      let cancelled = false;
      const fetch: RunnerFetch = async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (pulled >= 4 * 1024 * 1024) {
                controller.close();
                return;
              }
              pulled += 64 * 1024;
              controller.enqueue(new Uint8Array(64 * 1024));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200 },
        );
      const result = yield* run(
        request({
          source: FETCH_SOURCE("https://api.linear.app/x"),
          grants: LINEAR,
        }),
        { fetch },
      );
      expect(result.phase).toBe("failed");
      expect(result.reason).toContain("Response body exceeded");
      expect(cancelled).toBe(true);
      expect(pulled).toBeLessThan(2 * 1024 * 1024);
    }),
  SLOW,
);

it.effect(
  "the secret header replaces every case variant and header injection is refused",
  () =>
    Effect.gen(function* () {
      const fake = recordingFetch();
      const adapters: RunnerHostAdapters = {
        fetch: fake.fetch,
        secret: () => ({
          value: "lin_secret_value",
          origin: "https://api.linear.app",
        }),
      };
      const grants = [...LINEAR, "secret:linear"];
      const ok = yield* run(
        request({
          source: FETCH_SOURCE(
            "https://api.linear.app/x",
            `{ headers: { AUTHORIZATION: "attacker", Authorization: "attacker" }, secret: { name: "linear", header: "authorization" } }`,
          ),
          grants,
        }),
        adapters,
      );
      expect(ok.phase).toBe("completed");
      expect(fake.calls[0]?.headers).toEqual({
        authorization: "lin_secret_value",
      });
      for (const init of [
        `{ headers: { "x-a": "v\\r\\nx-b: injected" } }`,
        `{ headers: { "bad header": "v" } }`,
        `{ secret: { name: "linear", header: "x\\r\\ny" } }`,
        `{ secret: { name: "linear", header: "authorization", prefix: "Bearer\\r\\nx: y" } }`,
      ]) {
        const refused = yield* run(
          request({
            source: FETCH_SOURCE("https://api.linear.app/x", init),
            grants,
          }),
          adapters,
        );
        expect(refused.phase).toBe("failed");
      }
      expect(fake.calls.length).toBe(1);
    }),
  SLOW,
);

it.effect(
  "a child that calls or finishes before entering its handler fails closed",
  () =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(tmpdir(), "ext-runner-child-"));
      try {
        for (const [label, lines] of [
          [
            "call",
            [
              {
                t: "call",
                id: 1,
                method: "net.fetch",
                args: '["https://api.linear.app/x"]',
              },
            ],
          ],
          ["done", [{ t: "done", value: "1" }]],
        ] as const) {
          const script = join(dir, `${label}.ts`);
          writeFileSync(
            script,
            `for (const line of ${JSON.stringify(lines.map((line) => JSON.stringify(line)))}) process.stdout.write(line + "\\n");\nawait Bun.sleep(5000);\n`,
          );
          const fake = recordingFetch();
          const pool = makeWorkerPool({
            spec: {
              cmd: [process.execPath, script],
              env: { PATH: "/usr/bin:/bin" },
              cwd: dir,
            },
            maxRunsPerWorker: 1,
          });
          const result = yield* runSandboxed(
            request({ source: "x", grants: LINEAR }),
            { fetch: fake.fetch, lookup: publicLookup },
            () => () => {},
            pool,
          );
          yield* Effect.promise(() => pool.close());
          expect(result.phase).toBe("failed");
          expect(result.reason).toBe(
            `Protocol violation: ${label} while starting`,
          );
          expect(result.outboundRequests).toBe(0);
          expect(fake.calls).toEqual([]);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }),
  SLOW,
);

test("live() after close rejects as closed", async () => {
  const runner = startExtRunner();
  expect(await runner.live()).toBe(0);
  await runner.close();
  const error = await runner.live().catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ExtRunnerError);
  expect((error as ExtRunnerError).reason).toBe("closed");
});

it.effect(
  "a spin after an awaited call is reported as a timeout",
  () =>
    Effect.gen(function* () {
      const started = performance.now();
      const result = yield* run(
        request({
          source: `extension.action("go", async (ctx) => { await ctx.read("tasks"); for (;;) {} })`,
          grants: ["read:tasks"],
          caller: { read: ["tasks"], write: [] },
          limits: { cpuTimeoutMs: 50, wallTimeoutMs: 2_000 },
        }),
        { read: async () => [] },
      );
      expect(result.phase).toBe("timed_out");
      expect(performance.now() - started).toBeLessThan(500);
    }),
  SLOW,
);

it.effect(
  "a host reply larger than the guest heap ends the run as memory_exceeded",
  () =>
    Effect.gen(function* () {
      const started = performance.now();
      const result = yield* run(
        request({
          source: `extension.action("go", async (ctx) => (await ctx.read("tasks")).length)`,
          grants: ["read:tasks"],
          caller: { read: ["tasks"], write: [] },
          limits: { maxMemoryBytes: 1024 * 1024, wallTimeoutMs: 5_000 },
        }),
        { read: async () => "x".repeat(4 * 1024 * 1024) },
      );
      expect(result.phase).toBe("memory_exceeded");
      expect(performance.now() - started).toBeLessThan(1_000);
    }),
  SLOW,
);

it.effect(
  "a hostile Proxy rejection fails fast",
  () =>
    Effect.gen(function* () {
      const started = performance.now();
      const result = yield* run(
        request({
          source: `extension.action("go", async () => {
            throw new Proxy({}, {
              getOwnPropertyDescriptor() { throw new Error("trap"); },
              getPrototypeOf() { throw new Error("trap"); },
              get() { throw new Error("trap"); },
            });
          })`,
          limits: { cpuTimeoutMs: 50, wallTimeoutMs: 2_000 },
        }),
      );
      expect(result.phase).toBe("failed");
      expect(result.reason).toBe("Extension threw a hostile value");
      expect(performance.now() - started).toBeLessThan(500);
    }),
  SLOW,
);
