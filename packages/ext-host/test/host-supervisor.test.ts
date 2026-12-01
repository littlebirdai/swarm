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

const MACHINE = "machine-a";
const SLOW = 20_000;
const base = realpathSync(mkdtempSync(join(tmpdir(), "ext-host-")));
const root = join(base, "root");
const outside = join(base, "outside");
mkdirSync(root);
mkdirSync(outside);
writeFileSync(join(root, "inside.txt"), "inside");
writeFileSync(join(outside, "secret.txt"), "outside-secret");
symlinkSync(outside, join(root, "escape-dir"));
symlinkSync(join(outside, "secret.txt"), join(root, "escape-file"));
symlinkSync(join(outside, "created-by-extension.txt"), join(root, "dangling"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const SECRET_ENV = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  OPENAI_API_KEY: "sk-leak",
  ANTHROPIC_API_KEY: "ak-leak",
  AWS_SECRET_ACCESS_KEY: "aws-leak",
  AWS_REGION: "us-leak-1",
  GITHUB_TOKEN: "gh-leak",
  CONVEX_DEPLOY_KEY: "convex-leak",
  MY_SERVICE_SECRET: "svc-leak",
  DB_PASSWORD: "db-leak",
  DATABASE_URL: "postgres://app:leak@db.internal/app",
};

function grant(
  capabilities: string[],
  extra: Partial<HostGrant> = {},
): HostGrant {
  return {
    capabilities,
    grantedByMachineOwner: false,
    machineId: MACHINE,
    ...extra,
  };
}

function withHost<A, E>(
  body: (host: HostSupervisor["Service"]) => Effect.Effect<A, E>,
  options: { adapters?: HostAdapters; limits?: Partial<HostLimits> } = {},
) {
  return Effect.provide(
    Effect.flatMap(HostSupervisor, body),
    HostSupervisor.layer({
      machineId: MACHINE,
      env: SECRET_ENV,
      adapters: options.adapters,
      limits: {
        heartbeatIntervalMs: 50,
        heartbeatTimeoutMs: 1_000,
        stopGraceMs: 200,
        ...options.limits,
      },
    }),
  );
}

const alive = (pid: number | undefined) => {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const waitGone = (pid: number | undefined) =>
  Effect.promise(async () => {
    for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(10);
    return alive(pid);
  });

const TOOLS = `
extension.handle("read", (ctx, p) => ctx.fs.read(p.path));
extension.handle("write", (ctx, p) => ctx.fs.write(p.path, p.text));
extension.handle("list", (ctx, p) => ctx.fs.list(p.path));
extension.handle("exec", (ctx, p) => ctx.exec(p.command, p.args));
extension.handle("fetch", (ctx, p) => ctx.net.fetch(p.url));
extension.handle("provider", (ctx, p) => ctx.provider.run(p.agent, p.input));
extension.handle("globals", () => [typeof process, typeof Bun, typeof fetch, typeof require, typeof setTimeout]);
extension.handle("spin", () => { for (;;) {} });
`;

const failure = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.result(effect), (result) => {
    if (result._tag === "Success") throw new Error("expected a failure");
    return result.failure as { _tag: string; reason: string; phase?: string };
  });

test("before: a lexical prefix check and a shell string both let an extension escape", async () => {
  const naiveInside = (target: string) => resolve(target).startsWith(root);
  expect(naiveInside(join(root, "escape-file"))).toBe(true);
  expect(await Bun.file(join(root, "escape-file")).text()).toBe(
    "outside-secret",
  );
  const shell = Bun.spawn(["/bin/sh", "-c", `echo hello; echo injected`], {
    stdout: "pipe",
  });
  expect((await new Response(shell.stdout).text()).trim().split("\n")).toEqual([
    "hello",
    "injected",
  ]);
});

it.effect(
  "install, start, capability-checked call, stop",
  () =>
    withHost((host) =>
      Effect.gen(function* () {
        const installed = yield* host.install({
          id: "tools",
          source: TOOLS,
          grant: grant([`host.fs:${root}`]),
        });
        expect(installed.phase).toBe("installed");
        const running = yield* host.start("tools");
        expect(running.phase).toBe("running");
        expect(alive(running.pid)).toBe(true);
        expect(
          yield* host.invoke("tools", "read", {
            path: join(root, "inside.txt"),
          }),
        ).toBe("inside");
        expect(yield* host.invoke("tools", "globals")).toEqual(
          Array(5).fill("undefined"),
        );
        const stopped = yield* host.stop("tools");
        expect(stopped.phase).toBe("stopped");
        expect(yield* waitGone(running.pid)).toBe(false);
        const refused = yield* failure(
          host.invoke("tools", "read", { path: join(root, "inside.txt") }),
        );
        expect(refused._tag).toBe("HostRefusedError");
      }),
    ),
  SLOW,
);

it.effect(
  "host.fs refuses .. traversal and symlink escapes",
  () =>
    withHost((host) =>
      Effect.gen(function* () {
        const fsGrant = grant([`host.fs:${root}`]);
        for (const target of [
          `${root}/../outside/secret.txt`,
          join(root, "escape-file"),
          join(root, "escape-dir", "secret.txt"),
          join(root, "dangling"),
          `${root}-sibling/file`,
          "relative/path",
        ])
          expect(checkFs(fsGrant, MACHINE, target).ok).toBe(false);
        expect(
          checkFs(fsGrant, MACHINE, join(root, "new", "deep.txt")).ok,
        ).toBe(true);
        yield* host.install({ id: "fs", source: TOOLS, grant: fsGrant });
        yield* host.start("fs");
        for (const path of [
          `${root}/../outside/secret.txt`,
          join(root, "escape-file"),
          join(root, "escape-dir", "secret.txt"),
        ]) {
          const denied = yield* failure(host.invoke("fs", "read", { path }));
          expect(denied.reason).toContain("Missing capability: host.fs");
        }
        const dangling = yield* failure(
          host.invoke("fs", "write", {
            path: join(root, "dangling"),
            text: "x",
          }),
        );
        expect(dangling._tag).toBe("HostInvokeError");
        expect(existsSync(join(outside, "created-by-extension.txt"))).toBe(
          false,
        );
        yield* host.invoke("fs", "write", {
          path: join(root, "written.txt"),
          text: "ok",
        });
        expect(yield* host.invoke("fs", "list", { path: root })).toContain(
          "written.txt",
        );
      }),
    ),
  SLOW,
);

it.effect(
  "host.exec runs only allowlisted binaries with an argv array",
  () =>
    withHost((host) =>
      Effect.gen(function* () {
        const execGrant = grant(["host.exec:/bin/echo"]);
        expect(checkExec(execGrant, MACHINE, "echo", []).ok).toBe(false);
        expect(checkExec(execGrant, MACHINE, "/bin/echo", "hi; id").ok).toBe(
          false,
        );
        expect(checkExec(execGrant, MACHINE, "/bin/sh", ["-c", "id"]).ok).toBe(
          false,
        );
        yield* host.install({ id: "exec", source: TOOLS, grant: execGrant });
        yield* host.start("exec");
        const injected = "hello; echo injected $(id) `id`";
        const echoed = (yield* host.invoke("exec", "exec", {
          command: "/bin/echo",
          args: [injected],
        })) as {
          stdout: string;
        };
        expect(echoed.stdout).toBe(`${injected}\n`);
        const shell = yield* failure(
          host.invoke("exec", "exec", {
            command: "/bin/sh",
            args: ["-c", "id"],
          }),
        );
        expect(shell.reason).toBe("Missing capability: host.exec:/bin/sh");
      }),
    ),
  SLOW,
);

it.effect(
  "host.net matches the exact origin and refuses internal hosts",
  () =>
    Effect.gen(function* () {
      const seen: string[] = [];
      const adapters: HostAdapters = {
        fetch: async (url) => {
          seen.push(url);
          return new Response("pong", { status: 200 });
        },
      };
      const netGrant = grant(["host.net:https://api.example.com"]);
      for (const target of [
        "http://169.254.169.254/latest",
        "https://127.0.0.1/",
        "https://api.example.com.evil.io/",
        "http://api.example.com/",
      ])
        expect(checkHostNet(netGrant, MACHINE, target).ok).toBe(false);
      yield* withHost(
        (host) =>
          Effect.gen(function* () {
            yield* host.install({ id: "net", source: TOOLS, grant: netGrant });
            yield* host.start("net");
            expect(
              yield* host.invoke("net", "fetch", {
                url: "https://api.example.com/ping",
              }),
            ).toEqual({
              status: 200,
              body: "pong",
            });
            const ssrf = yield* failure(
              host.invoke("net", "fetch", {
                url: "http://169.254.169.254/latest",
              }),
            );
            expect(ssrf._tag).toBe("HostInvokeError");
          }),
        { adapters },
      );
      expect(seen).toEqual(["https://api.example.com/ping"]);
    }),
  SLOW,
);

it.effect(
  "host.unrestricted is honored only for the machine owner on the same machine",
  () =>
    withHost((host) =>
      Effect.gen(function* () {
        const wanted = ["host.unrestricted"];
        const cases: [HostGrant, boolean][] = [
          [grant(wanted), false],
          [
            grant(wanted, {
              grantedByMachineOwner: true,
              machineId: "machine-b",
            }),
            false,
          ],
          [
            grant(wanted, { grantedByMachineOwner: true, machineId: "" }),
            false,
          ],
          [grant([], { grantedByMachineOwner: true }), false],
          [grant(wanted, { grantedByMachineOwner: true }), true],
        ];
        for (const [candidate, honored] of cases) {
          expect(
            checkExec(candidate, MACHINE, "/bin/sh", ["-c", "true"]).ok,
          ).toBe(honored);
          expect(checkFs(candidate, MACHINE, "/etc/hosts").ok).toBe(honored);
          expect(checkProvider(candidate, MACHINE, "claude").ok).toBe(honored);
        }
        yield* host.install({
          id: "admin",
          source: TOOLS,
          grant: grant(wanted),
        });
        yield* host.start("admin");
        const refused = yield* failure(
          host.invoke("admin", "exec", { command: "/bin/echo", args: ["x"] }),
        );
        expect(refused.reason).toBe("Missing capability: host.exec:/bin/echo");
        yield* host.install({
          id: "owner",
          source: TOOLS,
          grant: grant(wanted, { grantedByMachineOwner: true }),
        });
        yield* host.start("owner");
        expect(
          yield* host.invoke("owner", "exec", {
            command: "/bin/echo",
            args: ["x"],
          }),
        ).toMatchObject({
          stdout: "x\n",
        });
      }),
    ),
  SLOW,
);

it.effect(
  "secrets are scrubbed from the extension process and from executed commands",
  () =>
    withHost((host) =>
      Effect.gen(function* () {
        const spec = hostSpawnSpec(SECRET_ENV);
        expect(Object.keys(spec.env).sort()).toEqual(["HOME", "PATH"]);
        const probe = Bun.spawn(
          [process.execPath, "-e", "console.log(JSON.stringify(process.env))"],
          {
            env: spec.env,
            stdout: "pipe",
          },
        );
        const childEnv = yield* Effect.promise(() =>
          new Response(probe.stdout).text(),
        );
        expect(childEnv).not.toContain("leak");
        yield* host.install({
          id: "env",
          source: TOOLS,
          grant: grant(["host.exec:/usr/bin/env"]),
        });
        yield* host.start("env");
        const env = (yield* host.invoke("env", "exec", {
          command: "/usr/bin/env",
          args: [],
        })) as { stdout: string };
        expect(env.stdout).toContain("PATH=");
        expect(env.stdout).not.toContain("leak");
      }),
    ),
  SLOW,
);

it.effect(
  "an extension that keeps crashing stops after three attempts",
  () =>
    withHost((host) =>
      Effect.gen(function* () {
        yield* host.install({
          id: "broken",
          source: `throw new Error("broken on load")`,
          grant: grant([]),
        });
        const refused = yield* failure(host.start("broken"));
        expect(refused.phase).toBe("crashed");
        const status = yield* host.status("broken");
        expect(status.crashCount).toBe(3);
        expect(status.pid).toBeUndefined();
        yield* Effect.promise(() => Bun.sleep(300));
        expect((yield* host.status("broken")).phase).toBe("crashed");
      }),
    ),
  SLOW,
);

it.effect(
  "a killed process is respawned once",
  () =>
    withHost((host) =>
      Effect.gen(function* () {
        yield* host.install({ id: "respawn", source: TOOLS, grant: grant([]) });
        const first = yield* host.start("respawn");
        process.kill(first.pid!, "SIGKILL");
        yield* host.waitFor("respawn", ["starting"]);
        const again = yield* host.waitFor("respawn", ["running"]);
        expect(again.pid).not.toBe(first.pid);
        expect(again.crashCount).toBe(1);
      }),
    ),
  SLOW,
);

it.effect(
  "revoke kills the process, fails in-flight calls, and refuses later starts",
  () =>
    withHost(
      (host) =>
        Effect.gen(function* () {
          yield* host.install({
            id: "rev",
            source: TOOLS,
            grant: grant(["provider:claude"]),
          });
          const running = yield* host.start("rev");
          const inFlight = yield* Effect.forkChild(
            Effect.result(host.invoke("rev", "provider", { agent: "claude" })),
          );
          yield* Effect.promise(() => Bun.sleep(100));
          const startedAt = performance.now();
          const revoked = yield* host.revoke("rev");
          expect(revoked.phase).toBe("revoked");
          expect(revoked.pid).toBeUndefined();
          const outcome = yield* Fiber.join(inFlight);
          expect(outcome._tag).toBe("Failure");
          expect(performance.now() - startedAt).toBeLessThan(500);
          expect(yield* waitGone(running.pid)).toBe(false);
          const start = yield* failure(host.start("rev"));
          expect(start).toMatchObject({
            _tag: "HostRefusedError",
            phase: "revoked",
          });
          expect((yield* failure(host.invoke("rev", "globals")))._tag).toBe(
            "HostRefusedError",
          );
        }),
      { adapters: { provider: () => new Promise(() => {}) } },
    ),
  SLOW,
);

it.effect(
  "grant updates apply to the next call",
  () =>
    withHost((host) =>
      Effect.gen(function* () {
        yield* host.install({
          id: "upd",
          source: TOOLS,
          grant: grant([`host.fs:${root}`]),
        });
        yield* host.start("upd");
        expect(
          yield* host.invoke("upd", "read", { path: join(root, "inside.txt") }),
        ).toBe("inside");
        yield* host.updateGrants("upd", grant([]));
        const denied = yield* failure(
          host.invoke("upd", "read", { path: join(root, "inside.txt") }),
        );
        expect(denied.reason).toContain("Missing capability: host.fs");
      }),
    ),
  SLOW,
);

it.effect(
  "a handler that blocks the event loop loses its heartbeat and is replaced",
  () =>
    withHost(
      (host) =>
        Effect.gen(function* () {
          yield* host.install({ id: "spin", source: TOOLS, grant: grant([]) });
          const first = yield* host.start("spin");
          const spin = yield* failure(host.invoke("spin", "spin"));
          expect(spin._tag).toBe("HostRefusedError");
          const again = yield* host.waitFor("spin", ["running"]);
          expect(again.pid).not.toBe(first.pid);
          expect(again.crashCount).toBe(1);
          expect(yield* waitGone(first.pid)).toBe(false);
        }),
      { limits: { heartbeatTimeoutMs: 150 } },
    ),
  SLOW,
);

it.effect(
  "a process over its memory budget is stopped",
  () =>
    withHost(
      (host) =>
        Effect.gen(function* () {
          yield* host.install({ id: "mem", source: TOOLS, grant: grant([]) });
          yield* Effect.result(host.start("mem"));
          const stopped = yield* host.waitFor("mem", ["stopped"]);
          expect(stopped.reason).toContain("exceeded");
          expect(stopped.pid).toBeUndefined();
        }),
      { limits: { maxMemoryBytes: 1024 } },
    ),
  SLOW,
);

test(
  "the Promise facade maps errors, honors abort, and kills children on close",
  async () => {
    const host = startExtHost({
      machineId: MACHINE,
      env: SECRET_ENV,
      adapters: { provider: () => new Promise(() => {}) },
    });
    await expect(host.start("missing")).rejects.toMatchObject({
      reason: "unknown_extension",
    });
    await host.install({
      id: "facade",
      source: TOOLS,
      grant: grant(["provider:claude"]),
    });
    const running = await host.start("facade");
    const controller = new AbortController();
    const pending = host.invoke(
      "facade",
      "provider",
      { agent: "claude" },
      controller.signal,
    );
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toBeDefined();
    const denied: unknown = await host
      .invoke("facade", "exec", { command: "/bin/sh", args: [] })
      .catch((error: unknown) => error);
    expect(denied).toBeInstanceOf(ExtHostError);
    expect((denied as ExtHostError).reason).toBe("invoke_failed");
    await host.close();
    for (let i = 0; i < 100 && alive(running.pid); i++) await Bun.sleep(10);
    expect(alive(running.pid)).toBe(false);
    await expect(host.status("facade")).rejects.toMatchObject({
      reason: "closed",
    });
  },
  SLOW,
);
