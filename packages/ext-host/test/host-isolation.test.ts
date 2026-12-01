import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import {
  checkExec,
  checkFs,
  checkHostNet,
  checkProvider,
  hostSpawnSpec,
  HostSupervisor,
  type HostAdapters,
  type HostGrant,
  type HostLimits,
} from "../src/effect";
import { ExtHostError, startExtHost } from "../src/index";

import {
  alive,
  failure,
  fsTree,
  grant,
  MACHINE,
  SECRET_ENV,
  SLOW,
  TOOLS,
  waitGone,
  withHost,
} from "./host-fixtures";

const { root } = fsTree();

it.effect(
  "a stack overflow inside a host call gives the guest no host object",
  () =>
    withHost((host) =>
      Effect.gen(function* () {
        yield* host.install({
          id: "esc",
          source: TOOLS,
          grant: grant([`host.fs:${root}`]),
        });
        yield* host.start("esc");
        for (const call of ["log", "read"]) {
          const found = (yield* host.invoke("esc", "escape", {
            call,
            path: join(root, "inside.txt"),
          })) as string[];
          expect(found.length).toBeGreaterThan(0);
          for (const entry of found) expect(entry).toBe("refused");
        }
        const builtins = (yield* host.invoke("esc", "builtins")) as string[];
        expect(builtins.slice(0, 6)).toEqual(Array(6).fill("undefined"));
        expect(builtins[6]).toBe("refused");
        expect(Math.abs(Number(builtins[7]) - Date.now())).toBeLessThan(5_000);
      }),
    ),
  SLOW,
);

it.effect(
  "a handler that spins past its turn limit is stopped",
  () =>
    withHost(
      (host) =>
        Effect.gen(function* () {
          yield* host.install({ id: "turn", source: TOOLS, grant: grant([]) });
          const running = yield* host.start("turn");
          const started = performance.now();
          const spin = yield* failure(host.invoke("turn", "spin"));
          expect(spin._tag).toBe("HostRefusedError");
          const stopped = yield* host.waitFor("turn", ["stopped"]);
          expect(stopped.reason).toContain("CPU turn limit");
          expect(performance.now() - started).toBeLessThan(1_000);
          expect(yield* waitGone(running.pid)).toBe(false);
        }),
      { limits: { turnTimeoutMs: 100, heartbeatTimeoutMs: 5_000 } },
    ),
  SLOW,
);

it.effect(
  "revoke kills running exec children and aborts in-flight fetches",
  () =>
    Effect.gen(function* () {
      const signals: AbortSignal[] = [];
      const adapters: HostAdapters = {
        fetch: (_url, init) => {
          signals.push(init.signal);
          return new Promise(() => {});
        },
      };
      yield* withHost(
        (host) =>
          Effect.gen(function* () {
            const marker = `7.${Date.now() % 100000}`;
            yield* host.install({
              id: "kill",
              source: TOOLS,
              grant: grant([
                "host.exec:/bin/sleep",
                "host.net:https://api.example.com",
              ]),
            });
            yield* host.start("kill");
            yield* Effect.forkChild(
              Effect.result(
                host.invoke("kill", "exec", {
                  command: "/bin/sleep",
                  args: [marker],
                }),
              ),
            );
            yield* Effect.forkChild(
              Effect.result(
                host.invoke("kill", "fetch", {
                  url: "https://api.example.com/slow",
                }),
              ),
            );
            let sleeper: number | undefined;
            for (
              let i = 0;
              i < 100 && (sleeper === undefined || signals.length === 0);
              i++
            ) {
              yield* Effect.promise(() => Bun.sleep(10));
              const found = Bun.spawnSync([
                "/usr/bin/pgrep",
                "-f",
                `/bin/sleep ${marker}`,
              ])
                .stdout.toString()
                .trim();
              if (found) sleeper = Number(found.split("\n")[0]);
            }
            expect(sleeper).toBeDefined();
            expect(alive(sleeper)).toBe(true);
            expect(signals[0]?.aborted).toBe(false);
            yield* host.revoke("kill");
            expect(signals[0]?.aborted).toBe(true);
            expect(yield* waitGone(sleeper)).toBe(false);
          }),
        { adapters },
      );
    }),
  SLOW,
);

it.effect(
  "concurrent capability calls are capped per extension",
  () =>
    Effect.gen(function* () {
      let started = 0;
      yield* withHost(
        (host) =>
          Effect.gen(function* () {
            yield* host.install({
              id: "fan",
              source: TOOLS,
              grant: grant(["provider:claude", `host.fs:${root}`]),
            });
            yield* host.start("fan");
            const refused = (yield* host.invoke("fan", "fanout", {
              count: 20,
              root,
            })) as string[];
            const message = "Too many concurrent capability calls (limit 16)";
            expect(refused).toEqual([
              ...Array(4).fill(message),
              `last: ${message}`,
            ]);
            expect(started).toBe(16);
          }),
        {
          adapters: {
            provider: () => {
              started++;
              return new Promise(() => {});
            },
          },
        },
      );
    }),
  SLOW,
);

it.effect(
  "host fetches refuse rebinding, redirects and oversized bodies",
  () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      let mode: "redirect" | "huge" = "redirect";
      const adapters: HostAdapters = {
        lookup: async (hostname) =>
          hostname === "rebind.example.com"
            ? ["169.254.169.254"]
            : ["93.184.216.34"],
        fetch: async (url, init) => {
          calls.push(`${init.redirect} ${url}`);
          if (mode === "redirect")
            return new Response(null, {
              status: 307,
              headers: { location: "http://127.0.0.1/" },
            });
          return new Response(new Uint8Array(3 * 1024 * 1024), { status: 200 });
        },
      };
      const netGrant = grant([
        "host.net:https://rebind.example.com",
        "host.net:https://api.example.com",
      ]);
      yield* withHost(
        (host) =>
          Effect.gen(function* () {
            yield* host.install({ id: "nets", source: TOOLS, grant: netGrant });
            yield* host.start("nets");
            const rebind = yield* failure(
              host.invoke("nets", "fetch", {
                url: "https://rebind.example.com/",
              }),
            );
            expect(rebind.reason).toContain("Refused rebind.example.com");
            expect(calls).toEqual([]);
            const redirect = yield* failure(
              host.invoke("nets", "fetch", {
                url: "https://api.example.com/r",
              }),
            );
            expect(redirect.reason).toContain("Redirect responses are refused");
            mode = "huge";
            const huge = yield* failure(
              host.invoke("nets", "fetch", {
                url: "https://api.example.com/big",
              }),
            );
            expect(huge.reason).toContain("Response body exceeded");
            expect(calls).toEqual([
              "manual https://api.example.com/r",
              "manual https://api.example.com/big",
            ]);
          }),
        { adapters },
      );
    }),
  SLOW,
);

it.effect(
  "fs.read refuses directories and files over the read cap",
  () =>
    withHost(
      (host) =>
        Effect.gen(function* () {
          writeFileSync(join(root, "big.txt"), "y".repeat(4096));
          yield* host.install({
            id: "cap",
            source: TOOLS,
            grant: grant([`host.fs:${root}`]),
          });
          yield* host.start("cap");
          const big = yield* failure(
            host.invoke("cap", "read", { path: join(root, "big.txt") }),
          );
          expect(big.reason).toContain("larger than 1024 bytes");
          const dir = yield* failure(
            host.invoke("cap", "read", { path: root }),
          );
          expect(dir.reason).toContain("Not a regular file");
          expect(
            yield* host.invoke("cap", "read", {
              path: join(root, "inside.txt"),
            }),
          ).toBe("inside");
        }),
      { limits: { maxReadBytes: 1024 } },
    ),
  SLOW,
);

it.effect(
  "a message over the size limit stops the extension",
  () =>
    withHost(
      (host) =>
        Effect.gen(function* () {
          yield* host.install({ id: "flood", source: TOOLS, grant: grant([]) });
          yield* host.start("flood");
          yield* Effect.result(
            host.invoke("flood", "flood", { bytes: 512 * 1024 }),
          );
          const stopped = yield* host.waitFor("flood", ["stopped"]);
          expect(stopped.reason).toBe("Message exceeded size limit");
        }),
      { limits: { maxMessageBytes: 64 * 1024 } },
    ),
  SLOW,
);

test("close rejects pending waiters as closed", async () => {
  const host = startExtHost({ machineId: MACHINE, env: SECRET_ENV });
  await host.install({ id: "wait", source: TOOLS, grant: grant([]) });
  const waiting = host
    .waitFor("wait", ["crashed"])
    .catch((error: unknown) => error);
  await Bun.sleep(20);
  await host.close();
  const error = await waiting;
  expect(error).toBeInstanceOf(ExtHostError);
  expect((error as ExtHostError).reason).toBe("closed");
});

it.effect(
  "a spin after an awaited call stops the extension without a handler result",
  () =>
    withHost(
      (host) =>
        Effect.gen(function* () {
          yield* host.install({
            id: "await-spin",
            source: `extension.handle("go", async (ctx) => { await ctx.fs.list(${JSON.stringify(root)}); for (;;) {} });`,
            grant: grant([`host.fs:${root}`]),
          });
          yield* host.start("await-spin");
          const refused = yield* failure(host.invoke("await-spin", "go"));
          expect(refused._tag).toBe("HostRefusedError");
          const stopped = yield* host.waitFor("await-spin", ["stopped"]);
          expect(stopped.reason).toContain("CPU turn limit");
        }),
      { limits: { turnTimeoutMs: 100, heartbeatTimeoutMs: 5_000 } },
    ),
  SLOW,
);
