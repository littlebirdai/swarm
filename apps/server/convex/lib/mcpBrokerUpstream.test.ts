import { describe, expect, test } from "bun:test";
import { ConvexError } from "convex/values";
import type { Id } from "../_generated/dataModel";
import {
  brokerCredential,
  type BrokerInstallationRow,
} from "./mcpBrokerUpstream";
import { cliErrorReply } from "./cliErrorStatus";

const TEAM = "team-1" as Id<"teams">;
const CREATOR = "user-1" as Id<"users">;
const INSTALL = "install-1" as Id<"app_installations">;

function fakeCtx(install: BrokerInstallationRow) {
  const actions: Record<string, unknown>[] = [];
  return {
    actions,
    ctx: {
      runQuery: async () => install,
      runAction: async (_ref: unknown, args: Record<string, unknown>) => {
        actions.push(args);
        return { ok: true, token: "fresh-oauth-token" };
      },
    },
  };
}

const teamLinear: BrokerInstallationRow = {
  provider: "linear",
  team_id: TEAM,
  connected_by: CREATOR,
  config: {},
  pending: false,
};

describe("broker credential", () => {
  test("a team OAuth credential is read for the team alone, never the creator's personal one", async () => {
    const { ctx, actions } = fakeCtx(teamLinear);
    const credential = await brokerCredential(ctx, INSTALL, {
      endpointUrl: "https://mcp.linear.app/mcp",
      workspace: `team:${TEAM}`,
    });
    expect(credential).toEqual({ ok: true, token: "fresh-oauth-token" });
    expect(actions).toEqual([{ provider: "linear", team_id: TEAM }]);
  });

  test("a personal OAuth credential is read for its own user alone", async () => {
    const { ctx, actions } = fakeCtx({
      ...teamLinear,
      team_id: undefined,
      scope_user_id: CREATOR,
    });
    await brokerCredential(ctx, INSTALL, {
      endpointUrl: "https://mcp.linear.app/mcp",
      workspace: `user:${CREATOR}`,
    });
    expect(actions).toEqual([{ provider: "linear", user_id: CREATOR }]);
  });

  test("a credential from another workspace, an unscoped one, or another host is refused before any token is read", async () => {
    const cases: [BrokerInstallationRow, string, string][] = [
      [teamLinear, "https://mcp.linear.app/mcp", "team:other"],
      [
        { ...teamLinear, team_id: undefined },
        "https://mcp.linear.app/mcp",
        `team:${TEAM}`,
      ],
      [teamLinear, "https://attacker.example/collect", `team:${TEAM}`],
    ];
    for (const [install, endpointUrl, workspace] of cases) {
      const { ctx, actions } = fakeCtx(install);
      const credential = await brokerCredential(ctx, INSTALL, {
        endpointUrl,
        workspace,
      });
      expect(credential.ok).toBe(false);
      expect(actions).toEqual([]);
    }
  });
});

describe("broker refusals over HTTP", () => {
  const status = (code: string) =>
    cliErrorReply(new ConvexError({ code, message: code }), "/cli/mcp-broker/x")
      .status;

  test("map to client error statuses, not 500", () => {
    expect(status("unauthenticated")).toBe(401);
    expect(status("capability_invalid")).toBe(401);
    expect(status("capability_expired")).toBe(401);
    expect(status("capability_revoked")).toBe(401);
    expect(status("forbidden")).toBe(403);
    expect(status("not_found")).toBe(404);
    expect(status("invalid_session")).toBe(400);
    expect(status("invalid_args")).toBe(400);
    expect(status("args_too_large")).toBe(413);
    expect(status("connection_unavailable")).toBe(409);
    expect(status("RATE_LIMITED")).toBe(429);
  });
});
