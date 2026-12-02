import { afterEach, expect, test } from "bun:test";
import { startExtHost, type ExtHostClient } from "@codecast/ext-host";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { createModLifecycle } from "./mod-lifecycle.js";

const GRANT = { capabilities: [], grantedByMachineOwner: false, machineId: "" };
const source = (version: string) => `
extension.handle("init", () => ({ version: ${JSON.stringify(version)} }));
extension.handle("version", () => ${JSON.stringify(version)});
`;

let host: ExtHostClient | null = null;
afterEach(async () => {
  await host?.close();
  host = null;
});

function newHost() {
  host = startExtHost({
    machineId: "machine-a",
    limits: { heartbeatIntervalMs: 50, stopGraceMs: 200 },
  });
  return host;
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

async function gone(h: ExtHostClient, name: string): Promise<boolean> {
  try {
    const status = await h.status(name);
    return status.phase === "uninstalled" && status.pid === undefined;
  } catch (err) {
    return (err as { reason?: string }).reason === "unknown_extension";
  }
}

test("a reload stops the old version before the new one installs, and only the new one runs", async () => {
  const h = newHost();
  const lifecycle = createModLifecycle(h);
  const first = await lifecycle.start({
    name: "m",
    source: source("v1"),
    grant: GRANT,
    init: null,
  });
  expect(first?.answer).toEqual({ version: "v1" });

  const stopping = lifecycle.stop("m");
  const second = await lifecycle.start({
    name: "m",
    source: source("v2"),
    grant: GRANT,
    init: null,
  });
  await stopping;
  expect(second?.answer).toEqual({ version: "v2" });
  expect(await h.invoke("m", "version")).toBe("v2");
  expect(alive(first?.pid)).toBe(false);
  expect(alive(second?.pid)).toBe(true);
});

test("a stop that arrives while a start is in flight leaves no sandbox running", async () => {
  const h = newHost();
  const lifecycle = createModLifecycle(h);
  const starting = lifecycle.start({
    name: "m",
    source: source("v1"),
    grant: GRANT,
    init: null,
  });
  await Promise.resolve();
  await lifecycle.stop("m");
  expect(await starting).toBeNull();
  await lifecycle.settled();
  expect(await gone(h, "m")).toBe(true);
});

test("a start that fails uninstalls what it installed and reports the failure", async () => {
  const h = newHost();
  const lifecycle = createModLifecycle(h);
  await expect(
    lifecycle.start({
      name: "m",
      source: `extension.handle("init", () => { throw new Error("boom"); });`,
      grant: GRANT,
      init: null,
    }),
  ).rejects.toThrow("boom");
  expect(await gone(h, "m")).toBe(true);
});

test("a stop that arrives while the sandbox is running init kills that sandbox", async () => {
  let entered!: () => void;
  const inInit = new Promise<void>((resolve) => (entered = resolve));
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  host = startExtHost({
    machineId: "machine-a",
    limits: { heartbeatIntervalMs: 50, stopGraceMs: 200 },
    adapters: {
      codecast: async () => {
        entered();
        await held;
        return null;
      },
    },
  });
  const h = host;
  const lifecycle = createModLifecycle(h);
  const starting = lifecycle.start({
    name: "m",
    source: `extension.handle("init", async (ctx) => { await ctx.codecast.call("publish", {}); return {}; });`,
    grant: GRANT,
    init: null,
  });
  await inInit;
  const pid = (await h.status("m")).pid;
  expect(alive(pid)).toBe(true);
  const stopping = lifecycle.stop("m");
  release();
  expect(await starting).toBeNull();
  await stopping;
  await pollUntil(() => !alive(pid), "the sandbox process to exit");
  expect(await gone(h, "m")).toBe(true);
});
