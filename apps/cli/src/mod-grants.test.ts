import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Command } from "commander";
import type { PublishDeps } from "./castApi.js";
import {
  formatGrants,
  registerModGrantsCommand,
} from "./mods/grants-command.js";
import { clearWorkspaceCache } from "./resolveWorkspace.js";

type Call = { path: string; body: Record<string, unknown> };

const calls: Call[] = [];
let activeTeamId: string | null = null;
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body = structuredClone(await request.json()) as Record<
        string,
        unknown
      >;
      calls.push({ path, body });
      if (path === "/cli/teams")
        return Response.json({
          teams: [{ _id: "team1", name: "Acme" }],
          active_team_id: activeTeamId,
          user_id: "u1",
        });
      const workspace = body.team_id ? `team:${body.team_id}` : "user:u1";
      if (path === "/cli/mods/grants")
        return Response.json({
          workspace,
          grants: [
            {
              extension_id: "linear-sync",
              state: "requested",
              capabilities: [],
              requested_capabilities: ["net:https://api.linear.app"],
            },
          ],
        });
      if (path === "/cli/mods/grant-move")
        return Response.json({
          workspace,
          state:
            body.move === "approve" || body.move === "resume"
              ? "granted"
              : body.move === "suspend"
                ? "suspended"
                : "revoked",
          capabilities:
            body.move === "revoke" ? [] : ["net:https://api.linear.app"],
        });
      return Response.json({ error: `unexpected ${path}` }, { status: 404 });
    },
  });
});

afterAll(() => server.stop(true));

afterEach(() => {
  calls.length = 0;
  activeTeamId = null;
  clearWorkspaceCache();
});

const deps: PublishDeps = {
  getCliEndpoint: () => ({
    siteUrl: `http://127.0.0.1:${server.port}`,
    apiToken: "token",
  }),
  detectCurrentSessionId: () => null,
};

async function run(...args: string[]): Promise<string[]> {
  const program = new Command().exitOverride();
  registerModGrantsCommand(program.command("mod"), deps);
  const printed: string[] = [];
  const log = console.log;
  console.log = (...parts: unknown[]) => printed.push(parts.join(" "));
  try {
    await program.parseAsync(["node", "swarm", "mod", ...args]);
  } finally {
    console.log = log;
  }
  return printed;
}

const grantCalls = () => calls.filter((call) => call.path !== "/cli/teams");

test("grants lists the active workspace, and --team personal names the personal one", async () => {
  activeTeamId = "team1";
  expect(await run("grants")).toEqual([
    "team:team1\nlinear-sync  requested    -  (requested: net:https://api.linear.app)",
  ]);
  expect(grantCalls()).toEqual([
    {
      path: "/cli/mods/grants",
      body: { api_token: "token", team_id: "team1" },
    },
  ]);
  calls.length = 0;
  await run("grants", "--team", "personal");
  expect(grantCalls()[0]?.body).toEqual({
    api_token: "token",
    personal: true,
  });
});

test("each move sends the workspace explicitly and the extension it names", async () => {
  expect(
    await run(
      "grants",
      "approve",
      "linear-sync",
      "--capability",
      "net:https://api.linear.app",
    ),
  ).toEqual([
    "ok linear-sync: grant granted in user:u1 (net:https://api.linear.app)",
  ]);
  for (const move of ["suspend", "resume", "revoke"])
    await run("grants", move, "linear-sync", "--team", "Acme");
  await run("grants", "approve", "linear-sync", "--no-capabilities");
  expect(grantCalls().map((call) => call.body)).toEqual([
    {
      api_token: "token",
      personal: true,
      extension_id: "linear-sync",
      move: "approve",
      capabilities: ["net:https://api.linear.app"],
    },
    ...["suspend", "resume", "revoke"].map((move) => ({
      api_token: "token",
      team_id: "team1",
      extension_id: "linear-sync",
      move,
    })),
    {
      api_token: "token",
      personal: true,
      extension_id: "linear-sync",
      move: "approve",
      capabilities: [],
    },
  ]);
});

test("a move refuses a team the caller does not belong to before calling the server", async () => {
  await expect(
    run("grants", "suspend", "linear-sync", "--team", "Elsewhere"),
  ).rejects.toThrow();
  expect(grantCalls()).toEqual([]);
});

test("an empty workspace says so", () => {
  expect(formatGrants("user:u1", [])).toBe("No extension grants in user:u1.");
});

test("approve refuses to send without an explicit capability list", async () => {
  await expect(run("grants", "approve", "linear-sync")).rejects.toThrow(
    "approve names what it grants",
  );
  await expect(
    run(
      "grants",
      "approve",
      "linear-sync",
      "--no-capabilities",
      "--capability",
      "net:https://api.linear.app",
    ),
  ).rejects.toThrow("not both");
  expect(calls).toEqual([]);
});
