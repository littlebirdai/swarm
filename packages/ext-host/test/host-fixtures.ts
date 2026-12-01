import { afterAll } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import {
  HostSupervisor,
  type HostAdapters,
  type HostGrant,
  type HostLimits,
} from "../src/effect";

export const MACHINE = "machine-a";
export const SLOW = 20_000;

export function fsTree() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ext-host-")));
  const root = join(base, "root");
  const outside = join(base, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(join(root, "inside.txt"), "inside");
  writeFileSync(join(outside, "secret.txt"), "outside-secret");
  symlinkSync(outside, join(root, "escape-dir"));
  symlinkSync(join(outside, "secret.txt"), join(root, "escape-file"));
  symlinkSync(
    join(outside, "created-by-extension.txt"),
    join(root, "dangling"),
  );
  afterAll(() => rmSync(base, { recursive: true, force: true }));
  return { base, root, outside };
}

export const SECRET_ENV = {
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

export function grant(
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

export const publicLookup = async () => ["93.184.216.34"];

export function withHost<A, E>(
  body: (host: HostSupervisor["Service"]) => Effect.Effect<A, E>,
  options: { adapters?: HostAdapters; limits?: Partial<HostLimits> } = {},
) {
  return Effect.provide(
    Effect.flatMap(HostSupervisor, body),
    HostSupervisor.layer({
      machineId: MACHINE,
      env: SECRET_ENV,
      adapters: { lookup: publicLookup, ...options.adapters },
      limits: {
        heartbeatIntervalMs: 50,
        heartbeatTimeoutMs: 1_000,
        stopGraceMs: 200,
        ...options.limits,
      },
    }),
  );
}

export const alive = (pid: number | undefined) => {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const waitGone = (pid: number | undefined) =>
  Effect.promise(async () => {
    for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(10);
    return alive(pid);
  });

export const TOOLS = `
extension.handle("read", (ctx, p) => ctx.fs.read(p.path));
extension.handle("write", (ctx, p) => ctx.fs.write(p.path, p.text));
extension.handle("list", (ctx, p) => ctx.fs.list(p.path));
extension.handle("exec", (ctx, p) => ctx.exec(p.command, p.args));
extension.handle("fetch", (ctx, p) => ctx.net.fetch(p.url));
extension.handle("provider", (ctx, p) => ctx.provider.run(p.agent, p.input));
extension.handle("globals", () => [typeof process, typeof Bun, typeof fetch, typeof require, typeof setTimeout]);
extension.handle("spin", () => { for (;;) {} });
extension.handle("flood", (ctx, p) => { ctx.log("x".repeat(p.bytes)); return "sent"; });
extension.handle("fanout", async (ctx, p) => {
  const refused = [];
  for (let i = 0; i < p.count; i++) ctx.provider.run("claude", {}).catch((error) => refused.push(error.message));
  try { await ctx.fs.list(p.root); } catch (error) { refused.push("last: " + error.message); }
  return refused;
});
extension.handle("builtins", () => ["ShadowRealm", "Temporal", "WebAssembly", "eval", "Function", "Intl"].map((name) => typeof globalThis[name])
  .concat([(() => { try { return String((function () {}).constructor("return 1")()); } catch { return "refused"; } })(), String(Date.now())]));
extension.handle("escape", (ctx, p) => {
  const found = [];
  const probe = (error) => {
    try { return String(error.constructor.constructor("return typeof process")()); } catch { return "refused"; }
  };
  const dive = (depth) => {
    try { dive(depth + 1); } catch (overflow) {
      if (found.length < 3) {
        found.push(probe(overflow));
        try { p.call === "log" ? ctx.log("x") : ctx.fs.read(p.path); } catch (hostError) { found.push(probe(hostError)); }
      }
    }
  };
  dive(0);
  return found;
});
`;

export const failure = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.result(effect), (result) => {
    if (result._tag === "Success") throw new Error("expected a failure");
    return result.failure as { _tag: string; reason: string; phase?: string };
  });
