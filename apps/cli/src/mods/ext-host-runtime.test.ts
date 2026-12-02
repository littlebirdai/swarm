import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { patchEnv } from "@codecast/test-helpers/patchEnv";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { buildMod } from "./build.js";
import type { LocalGrant } from "./ext-host-calls.js";
import { startLocalMods } from "./ext-host-runtime.js";
import { localDeviceName } from "./local-identity.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mods-ext-host-"));
let restoreEnv: () => void;
let localCode = "";

const LOCAL = `
import type { LocalRegister } from "codecast-mod/local";
export const register: LocalRegister = (on) => {
  on("local.start", ($) => $.publish("started", $.device));
  on("local.call", { method: "echo" }, (_$, e) => ({ echoed: e.args, caller: e.caller?.id ?? null }));
  on("local.call", { method: "shell" }, async ($) => (await $.sh("echo hi")).stdout.trim());
  on("local.call", { method: "escape" }, () => [typeof process, typeof Bun, typeof fetch, typeof setTimeout]);
};
`;

beforeAll(async () => {
  restoreEnv = patchEnv({ CODECAST_DIR: dir });
  const modDir = path.join(dir, "mod");
  fs.mkdirSync(modDir);
  fs.writeFileSync(
    path.join(modDir, "codecast-mod.json"),
    JSON.stringify({
      name: "echo",
      title: "Echo",
      version: "1.0.0",
      local: { main: "local.ts" },
    }),
  );
  fs.writeFileSync(
    path.join(modDir, "ui.tsx"),
    "export function register() {}\n",
  );
  fs.writeFileSync(path.join(modDir, "local.ts"), LOCAL);
  const built = await buildMod(modDir);
  if (!built.ok) throw new Error(built.errors.join("\n"));
  localCode = built.local!.code;
});

afterAll(() => {
  restoreEnv();
  fs.rmSync(dir, { recursive: true, force: true });
});

type Seen = {
  reports: any[];
  published: any[];
  finished: any[];
  started: string[];
};

async function withRuntime(
  mod: Record<string, unknown>,
  calls: { id: string; name: string; method: string; args: unknown }[],
  until: (seen: Seen) => boolean,
): Promise<Seen> {
  const seen: Seen = { reports: [], published: [], finished: [], started: [] };
  let pending = [...calls];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: any) => {
    const route = String(url).replace("https://x.test", "");
    const { api_token: _token, ...body } = init?.body
      ? structuredClone(JSON.parse(init.body))
      : {};
    if (route === "/cli/mods/local-report") seen.reports.push(body);
    if (route === "/cli/mods/publish-state") seen.published.push(body);
    if (route === "/cli/mods/finish-call") seen.finished.push(body);
    if (route === "/cli/mods/local")
      return Response.json({
        mods: [{ id: "m", rev: 1, enabled: true, manifest: {}, ...mod }],
      });
    if (route === "/cli/mods/claim-calls") {
      const out = pending;
      pending = [];
      return Response.json({ calls: out });
    }
    return Response.json({});
  }) as typeof fetch;
  const runtime = startLocalMods({
    endpoint: () => ({ siteUrl: "https://x.test", apiToken: "t" }),
    log: (m) => {
      if (m.startsWith("[MODS] started")) {
        seen.started.push(m);
        runtime.wakeCalls();
      }
    },
    machineId: "machine-a",
  });
  try {
    await pollUntil(() => until(seen), "the local runtime", { ms: 15_000 });
  } finally {
    await runtime.stop();
    globalThis.fetch = realFetch;
  }
  return seen;
}

const granted = (capabilities: string[] = []): LocalGrant => ({
  state: "granted",
  capabilities,
});

describe("the sandboxed runtime runs a local half only under an active extension grant", () => {
  test("a granted mod starts in the sandbox, publishes, says it runs here and answers a call", async () => {
    const seen = await withRuntime(
      { name: "echo", local_code: localCode, grant: granted() },
      [{ id: "c1", name: "echo", method: "echo", args: { a: 1 } }],
      (s) =>
        s.finished.length > 0 &&
        s.published.length > 0 &&
        s.reports.some((r) => r.state === "running"),
    );
    expect(seen.reports).toContainEqual(
      expect.objectContaining({
        name: "echo",
        device_name: localDeviceName(),
        state: "running",
      }),
    );
    expect(seen.published[0]).toMatchObject({
      name: "echo",
      key: "started",
      value: localDeviceName(),
    });
    expect(seen.finished[0]).toEqual({
      id: "c1",
      result: { echoed: { a: 1 }, caller: null },
    });
  });

  test("the local half sees no process, Bun, fetch or timers", async () => {
    const seen = await withRuntime(
      { name: "echo", local_code: localCode, grant: granted() },
      [{ id: "c2", name: "echo", method: "escape", args: null }],
      (s) => s.finished.length > 0,
    );
    expect(seen.finished[0].result).toEqual(Array(4).fill("undefined"));
  });

  test("a call that needs host.exec:sh is refused when the grant does not hold it", async () => {
    const seen = await withRuntime(
      { name: "echo", local_code: localCode, grant: granted() },
      [{ id: "c3", name: "echo", method: "shell", args: null }],
      (s) => s.finished.length > 0,
    );
    expect(seen.finished[0].error).toContain(
      "Missing capability: host.exec:sh",
    );
  });

  test("a call that needs host.exec:sh runs when the grant holds it", async () => {
    const seen = await withRuntime(
      {
        name: "echo",
        local_code: localCode,
        grant: granted(["host.exec:sh"]),
      },
      [{ id: "c4", name: "echo", method: "shell", args: null }],
      (s) => s.finished.length > 0,
    );
    expect(seen.finished[0]).toEqual({ id: "c4", result: "hi" });
  });

  for (const grant of [
    null,
    { state: "requested", capabilities: [] },
    { state: "suspended", capabilities: [] },
    { state: "revoked", capabilities: [] },
  ])
    test(`a mod whose grant is ${grant?.state ?? "missing"} does not start and says why`, async () => {
      const seen = await withRuntime(
        { name: "echo", local_code: localCode, grant },
        [],
        (s) => s.reports.length > 0,
      );
      expect(seen.started).toEqual([]);
      expect(seen.reports[0]).toMatchObject({
        name: "echo",
        state: "failed",
        error: expect.stringContaining(
          `the extension grant is ${grant?.state ?? "missing"}`,
        ),
      });
    });

  test("a mod turned off for this machine does not start and says so", async () => {
    const seen = await withRuntime(
      {
        name: "echo",
        local_code: localCode,
        grant: granted(),
        local_off: [localDeviceName()],
      },
      [],
      (s) => s.reports.length > 0,
    );
    expect(seen.started).toEqual([]);
    expect(seen.reports[0]).toMatchObject({ name: "echo", state: "off" });
  });
});
