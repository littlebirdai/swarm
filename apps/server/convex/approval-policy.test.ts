import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import {
  STEER_BATON_CAPABILITY,
  type CanonicalEvent,
} from "@codecast/edge-contract";
import { shellRequest } from "@codecast/policy/permissionRules";
import { asUser } from "../test-helpers/database.testkit";
import { installEdgePromptTestClock } from "../test-helpers/edge-prompt.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  boot,
  machine,
  setupRunLease,
  start,
} from "../test-helpers/run-lease.testkit";
import schema from "./schema";

setDefaultTimeout(60_000);
installEdgePromptTestClock();

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./approvalPolicy.ts": () => import("./approvalPolicy"),
  "./permissionRules.ts": () => import("./permissionRules"),
  "./permissions.ts": () => import("./permissions"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
};

async function setupPolicyFixture() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const admin = await ctx.db.insert("users", {
      email: "admin@example.com",
      name: "Admin",
      last_heartbeat: Date.now(),
    } as any);
    const owner = await ctx.db.insert("users", {
      email: "owner@example.com",
      name: "Owner",
      last_heartbeat: Date.now(),
    } as any);
    const holder = await ctx.db.insert("users", {
      email: "holder@example.com",
      name: "Holder",
      last_heartbeat: Date.now(),
    } as any);
    const team = await ctx.db.insert("teams", {
      name: "Core",
      created_at: 1,
      invite_code: "core-invite",
    } as any);
    await ctx.db.insert("team_memberships", {
      team_id: team,
      user_id: admin,
      role: "admin",
      joined_at: 1,
    } as any);
    await ctx.db.insert("team_memberships", {
      team_id: team,
      user_id: owner,
      role: "member",
      joined_at: 1,
    } as any);
    await ctx.db.insert("team_memberships", {
      team_id: team,
      user_id: holder,
      role: "member",
      joined_at: 1,
    } as any);
    await ctx.db.insert("devices", {
      user_id: owner,
      device_id: "mac-owner",
      label: "Owner Mac",
      platform: "darwin",
      last_seen: Date.now(),
    } as any);
    const teamConv = await ctx.db.insert("conversations", {
      user_id: owner,
      owner_device_id: "mac-owner",
      team_id: team,
      is_private: false,
      team_visibility: "full",
      session_id: "s-team",
      title: "Team session",
      created_at: 1,
      updated_at: 1,
      git_remote_url: "git@github.com:acme/app.git",
      git_root: "/src/app",
    } as any);
    const personalConv = await ctx.db.insert("conversations", {
      user_id: owner,
      owner_device_id: "mac-owner",
      is_private: true,
      session_id: "s-personal",
      title: "Personal session",
      created_at: 1,
      updated_at: 1,
      git_remote_url: "git@github.com:acme/app.git",
      git_root: "/src/app",
    } as any);
    return { admin, owner, holder, team, teamConv, personalConv };
  });
  const { api } = await import("./_generated/api");
  return {
    t,
    ids,
    api,
    asAdmin: t.withIdentity({ subject: `${ids.admin}|x` } as any),
    asOwner: t.withIdentity({ subject: `${ids.owner}|x` } as any),
    asHolder: t.withIdentity({ subject: `${ids.holder}|x` } as any),
  };
}

describe("approval policy settings and enforcement", () => {
  test("only team admins can write team approval policy, while members can read it", async () => {
    const { api, ids, asAdmin, asOwner } = await setupPolicyFixture();
    await expect(
      asOwner.mutation(api.approvalPolicy.setTeamPolicy, {
        team_id: ids.team,
        policy: {
          actions: { bash: { level: "always_ask", enforcement: "team" } },
        },
      }),
    ).rejects.toThrow();

    await asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
      team_id: ids.team,
      policy: {
        actions: { bash: { level: "always_ask", enforcement: "team" } },
      },
    });

    const memberView = await asOwner.query(api.approvalPolicy.getTeamPolicy, {
      team_id: ids.team,
    });
    expect(memberView).toEqual({
      team_id: ids.team,
      policy: {
        actions: { bash: { level: "always_ask", enforcement: "team" } },
      },
      can_edit: false,
    });

    const adminView = await asAdmin.query(api.approvalPolicy.getTeamPolicy, {
      team_id: ids.team,
    });
    expect(adminView?.can_edit).toBe(true);
  });

  test("enforces all four policy levels and lets denylist win over allowlist", async () => {
    const { api, ids, asAdmin, asOwner } = await setupPolicyFixture();
    await asOwner.mutation(api.permissionRules.add, {
      project: "acme/app",
      scope: `team:${ids.team}`,
      permission: "bash",
      pattern: "git *",
      action: "allow",
    });

    await asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
      team_id: ids.team,
      policy: {
        actions: { bash: { level: "agent_decides", enforcement: "team" } },
      },
    });
    expect(
      await asOwner.query(api.permissionRules.check, {
        conversation_id: ids.teamConv,
        request: shellRequest("git status"),
      }),
    ).toMatchObject({ action: "allow", level: "agent_decides" });

    await asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
      team_id: ids.team,
      policy: {
        actions: { bash: { level: "always_ask", enforcement: "team" } },
      },
    });
    expect(
      await asOwner.query(api.permissionRules.check, {
        conversation_id: ids.teamConv,
        request: shellRequest("git status"),
      }),
    ).toMatchObject({ action: "ask", level: "always_ask" });

    await asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
      team_id: ids.team,
      policy: {
        actions: { bash: { level: "never", enforcement: "team" } },
      },
    });
    expect(
      await asOwner.query(api.permissionRules.check, {
        conversation_id: ids.teamConv,
        request: shellRequest("git status"),
      }),
    ).toMatchObject({ action: "deny", reason: "policy", level: "never" });

    await asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
      team_id: ids.team,
      policy: {
        actions: { bash: { level: "always_allow", enforcement: "team" } },
        denylist: [
          {
            permission: "bash",
            pattern: "git push --force *",
            action: "deny",
          },
        ],
      },
    });
    expect(
      await asOwner.query(api.permissionRules.check, {
        conversation_id: ids.teamConv,
        request: shellRequest("bun test"),
      }),
    ).toMatchObject({ action: "allow", level: "always_allow" });
    expect(
      await asOwner.query(api.permissionRules.check, {
        conversation_id: ids.teamConv,
        request: shellRequest("git push --force origin main"),
      }),
    ).toMatchObject({ action: "deny", reason: "rule", level: "always_allow" });
  });

  test("distinguishes team enforcement from user setting and lets machine owner win", async () => {
    const { api, ids, asAdmin, asOwner } = await setupPolicyFixture();
    await asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
      team_id: ids.team,
      policy: {
        actions: {
          bash: { level: "always_ask", enforcement: "team" },
          edit: { level: "always_ask", enforcement: "user" },
        },
      },
    });
    await asOwner.mutation(api.approvalPolicy.setUserPolicy, {
      policy: {
        actions: {
          bash: "always_allow",
          edit: "always_allow",
        },
      },
    });

    expect(
      await asOwner.query(api.approvalPolicy.resolveForConversation, {
        conversation_id: ids.teamConv,
        action_type: "bash",
      }),
    ).toEqual({ level: "always_ask", source: "team" });
    expect(
      await asOwner.query(api.approvalPolicy.resolveForConversation, {
        conversation_id: ids.teamConv,
        action_type: "edit",
      }),
    ).toEqual({ level: "always_allow", source: "user" });

    await asOwner.mutation(api.approvalPolicy.setDevicePolicy, {
      device_id: "mac-owner",
      policy: {
        actions: {
          bash: "never",
        },
      },
    });
    expect(
      await asOwner.query(api.approvalPolicy.resolveForConversation, {
        conversation_id: ids.teamConv,
        action_type: "bash",
      }),
    ).toEqual({ level: "never", source: "machine_owner" });
    expect(
      await asOwner.query(api.permissionRules.check, {
        conversation_id: ids.teamConv,
        request: shellRequest("bun test"),
      }),
    ).toMatchObject({
      action: "deny",
      reason: "policy",
      level: "never",
      source: "machine_owner",
    });
  });

  test("refuses remember from a holder on unfenced permission answers", async () => {
    const { api, ids, t, asHolder } = await setupPolicyFixture();
    const permissionId = await t.run((ctx) =>
      ctx.db.insert("pending_permissions", {
        conversation_id: ids.teamConv,
        session_id: "s-team",
        tool_name: "Bash",
        arguments_preview: "bun test",
        status: "pending",
        created_at: Date.now(),
        owner_user_id: ids.owner,
        rule_request: shellRequest("bun test"),
      } as any),
    );
    await expect(
      asHolder.mutation(api.permissions.updatePermissionStatus, {
        permission_id: permissionId,
        status: "approved",
        remember: true,
      }),
    ).rejects.toThrow(
      "Only the session owner can save a permanent approval rule.",
    );

    const stranger = await t.run((ctx) =>
      ctx.db.insert("users", {
        email: "stranger@example.com",
        name: "Stranger",
      } as any),
    );
    const asStranger = t.withIdentity({ subject: `${stranger}|x` } as any);
    await expect(
      asStranger.mutation(api.permissions.updatePermissionStatus, {
        permission_id: permissionId,
        status: "approved",
        remember: true,
      }),
    ).rejects.toThrow(
      "Unauthorized: can only manage permissions for your own conversations",
    );
  });

  test("ignores team policy when conversation owner is no longer a team member", async () => {
    const { api, ids, t, asAdmin, asOwner } = await setupPolicyFixture();
    await asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
      team_id: ids.team,
      policy: {
        actions: { bash: { level: "never", enforcement: "team" } },
      },
    });
    expect(
      await asOwner.query(api.approvalPolicy.resolveForConversation, {
        conversation_id: ids.teamConv,
        action_type: "bash",
      }),
    ).toEqual({ level: "never", source: "team" });

    await t.run(async (ctx) => {
      const membership = await ctx.db
        .query("team_memberships")
        .withIndex("by_user_team", (q) =>
          q.eq("user_id", ids.owner).eq("team_id", ids.team),
        )
        .first();
      if (membership) await ctx.db.delete(membership._id);
    });

    expect(
      await asOwner.query(api.approvalPolicy.resolveForConversation, {
        conversation_id: ids.teamConv,
        action_type: "bash",
      }),
    ).toEqual({ level: "agent_decides", source: "default" });
  });

  test("user allowlist does not override a team-enforced action while user denylist still applies", async () => {
    const { api, ids, asAdmin, asOwner } = await setupPolicyFixture();
    await asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
      team_id: ids.team,
      policy: {
        actions: { bash: { level: "agent_decides", enforcement: "team" } },
      },
    });
    await asOwner.mutation(api.approvalPolicy.setUserPolicy, {
      policy: {
        actions: {},
        allowlist: [{ permission: "bash", pattern: "git *", action: "allow" }],
        denylist: [
          {
            permission: "bash",
            pattern: "git push --force *",
            action: "deny",
          },
        ],
      },
    });

    expect(
      await asOwner.query(api.permissionRules.check, {
        conversation_id: ids.teamConv,
        request: shellRequest("git status"),
      }),
    ).toMatchObject({ action: "ask", level: "agent_decides", source: "team" });

    expect(
      await asOwner.query(api.permissionRules.check, {
        conversation_id: ids.teamConv,
        request: shellRequest("git push --force origin main"),
      }),
    ).toMatchObject({ action: "deny", reason: "rule" });
  });

  test("rejects mismatched rule actions and oversized lists in policy validators", async () => {
    const { api, ids, asAdmin, asOwner } = await setupPolicyFixture();
    await expect(
      asAdmin.mutation(api.approvalPolicy.setTeamPolicy, {
        team_id: ids.team,
        policy: {
          actions: {},
          allowlist: [
            { permission: "bash", pattern: "git *", action: "deny" as any },
          ],
        },
      }),
    ).rejects.toThrow();

    await expect(
      asOwner.mutation(api.approvalPolicy.setUserPolicy, {
        policy: {
          actions: {},
          denylist: [
            { permission: "bash", pattern: "git *", action: "allow" as any },
          ],
        },
      }),
    ).rejects.toThrow();

    const oversized = Array.from({ length: 129 }, (_, i) => ({
      permission: "bash",
      pattern: `cmd-${i} *`,
      action: "deny" as const,
    }));
    await expect(
      asOwner.mutation(api.approvalPolicy.setUserPolicy, {
        policy: { actions: {}, denylist: oversized },
      }),
    ).rejects.toThrow();
  });
});

describe("fenced prompt classification and holder remember refusal", () => {
  test("escalates workspace reads and unclassifiable prompts, and refuses remember from a holder", async () => {
    const { api, internal } = await import("./_generated/api");
    const f = await setupRunLease();
    const { holder } = await f.t.run(async ({ db }) => {
      const rows = fixtureRows(db, "approval-policy-fenced");
      const holder = await rows.user({ name: "Holder" });
      await db.patch(f.conversation, {
        share_token: "shared-prompt",
        git_remote_url: "git@github.com:acme/app.git",
        git_root: "/src/app",
      });
      const binding = (await db.get(f.binding))!;
      await db.patch(f.binding, {
        capabilities: [...binding.capabilities!, STEER_BATON_CAPABILITY],
      });
      await db.insert("share_redemptions", {
        conversation_id: f.conversation,
        user_id: holder,
        token: "shared-prompt",
        used_at: start,
      });
      await db.insert("session_participants", {
        conversation_id: f.conversation,
        user_id: holder,
        rung: "drive",
        granted_by: f.owner,
        revision: 1,
        updated_at: start,
      });
      await db.insert("claims", {
        conversation_id: f.conversation,
        kind: "steer",
        holder,
        token: 1,
        lease_until: start + 5_000,
      });
      return { holder };
    });

    const lease = await f.claim("approval-fenced-run");
    if (lease.status !== "granted") throw new Error("Expected run lease");
    const base = {
      v: 1,
      session: f.conversation,
      run: 1,
      source: "provider",
      turn: "turn-1",
      at: start,
    } as const;
    const events: CanonicalEvent[] = [
      { ...base, seq: 1, kind: "turn.started", body: {} },
      {
        ...base,
        seq: 2,
        kind: "prompt.opened",
        body: {
          prompt_id: "read-in-workspace",
          kind: "permission",
          tool_call_id: "call-1",
          tool_name: "Read",
          rule_request: {
            permission: "read",
            patterns: ["/src/app/README.md"],
            always: ["/src/app/*"],
          },
          summary: "Read README.md",
          options: [
            { id: "once", label: "Allow once", kind: "allow_once" },
            { id: "always", label: "Always allow", kind: "allow_always" },
          ],
        },
      },
      {
        ...base,
        seq: 3,
        kind: "prompt.opened",
        body: {
          prompt_id: "bare-unclassifiable",
          kind: "question",
        },
      },
      {
        ...base,
        seq: 4,
        kind: "prompt.opened",
        body: {
          prompt_id: "routine-with-permanent-option",
          kind: "question",
          summary: "Pick a mode",
          options: [
            { id: "pick", label: "Use strict mode", kind: "allow_once" },
            { id: "perm", label: "Always allow", kind: "allow_always" },
          ],
        },
      },
      {
        ...base,
        seq: 5,
        kind: "context",
        body: {
          data: {
            prompt_id: "routine-with-permanent-option",
            questions: [{ id: "mode", is_secret: false }],
          },
        },
      },
    ];
    expect(
      await f.t.mutation(internal.edgeRunLease.append, {
        ...f.requestFence(lease.fencing_token),
        events_json: JSON.stringify(events),
      }),
    ).toMatchObject({ status: "appended" });

    const leaseRow = (await f.t.run(({ db }) =>
      db.query("run_leases").unique(),
    ))!;
    const address = (prompt_id: string) => ({
      conversation_id: f.conversation,
      run: 1,
      lease_id: leaseRow._id,
      turn_id: "turn-1",
      prompt_id,
    });

    const holderBrowser = asUser(f.t, holder);
    const ownerBrowser = asUser(f.t, f.owner);
    const stranger = await f.t.run(({ db }) =>
      fixtureRows(db, "approval-stranger").user({ name: "Stranger" }),
    );
    const strangerBrowser = asUser(f.t, stranger);

    await expect(
      strangerBrowser.mutation(api.permissions.answerPrompt, {
        ...address("read-in-workspace"),
        answer: { behavior: "allow", remember: true },
      }),
    ).rejects.toThrow(
      "The prompt has closed or you no longer have permission to answer it.",
    );

    await expect(
      holderBrowser.mutation(api.permissions.answerPrompt, {
        ...address("read-in-workspace"),
        answer: { behavior: "allow" },
      }),
    ).rejects.toThrow(
      "The prompt has closed or you no longer have permission to answer it.",
    );

    await expect(
      holderBrowser.mutation(api.permissions.answerPrompt, {
        ...address("bare-unclassifiable"),
        answer: null,
      }),
    ).rejects.toThrow(
      "The prompt has closed or you no longer have permission to answer it.",
    );

    await expect(
      holderBrowser.mutation(api.permissions.answerPrompt, {
        ...address("read-in-workspace"),
        answer: { behavior: "allow", remember: true },
      }),
    ).rejects.toThrow(
      "Only the session owner can save a permanent approval rule.",
    );

    await expect(
      holderBrowser.mutation(api.permissions.answerPrompt, {
        ...address("routine-with-permanent-option"),
        answer: { option_id: "perm" },
      }),
    ).rejects.toThrow(
      "Only the session owner can save a permanent approval rule.",
    );

    await ownerBrowser.mutation(api.permissions.answerPrompt, {
      ...address("read-in-workspace"),
      answer: { behavior: "allow", remember: true },
    });
    const nextCommand = await f.t.mutation(
      internal.permissions.nextEdgePromptAnswer,
      { bearer: f.bearer, machine, boot },
    );
    expect(nextCommand).toMatchObject({
      status: "command",
      name: "prompt_answer",
      args: { answer: { behavior: "allow" } },
    });
    if (nextCommand.status === "command") {
      expect(Object.keys(nextCommand.args.answer as object)).toEqual([
        "behavior",
      ]);
    }
    const saved = await f.t.run(({ db }) =>
      db.query("permission_rules").collect(),
    );
    expect(saved).toMatchObject([
      {
        user_id: f.owner,
        permission: "read",
        pattern: "/src/app/*",
        action: "allow",
      },
    ]);
  });

  test("keeps prompt in feed when rule_request is opaque or oversized", async () => {
    const { api, internal } = await import("./_generated/api");
    const f = await setupRunLease();
    const lease = await f.claim("approval-large-rule");
    if (lease.status !== "granted") throw new Error("Expected run lease");
    const base = {
      v: 1,
      session: f.conversation,
      run: 1,
      source: "provider",
      turn: "turn-large",
      at: start,
    } as const;
    const largePatterns = Array.from(
      { length: 32 },
      (_, i) => `${i}-` + "a".repeat(950),
    );
    const largeAlways = Array.from(
      { length: 8 },
      (_, i) => `${i}-` + "b".repeat(950),
    );
    const events: CanonicalEvent[] = [
      { ...base, seq: 1, kind: "turn.started", body: {} },
      {
        ...base,
        seq: 2,
        kind: "prompt.opened",
        body: {
          prompt_id: "opaque-prompt",
          kind: "permission",
          summary: "Run opaque command",
          rule_request: {
            permission: "bash",
            patterns: ["x".repeat(31_000)],
            always: [],
            opaque: true,
          },
        },
      },
      {
        ...base,
        seq: 3,
        kind: "prompt.opened",
        body: {
          prompt_id: "huge-rule-prompt",
          kind: "permission",
          summary: "Run huge command",
          rule_request: {
            permission: "bash",
            patterns: largePatterns,
            always: largeAlways,
          },
        },
      },
    ];
    expect(
      await f.t.mutation(internal.edgeRunLease.append, {
        ...f.requestFence(lease.fencing_token),
        events_json: JSON.stringify(events),
      }),
    ).toMatchObject({ status: "appended" });

    const ownerBrowser = asUser(f.t, f.owner);
    const feed = await ownerBrowser.query(api.permissions.getFencedPromptFeed, {
      conversation_id: f.conversation,
    });
    expect(feed.prompts.map((p) => p.prompt_id)).toEqual([
      "opaque-prompt",
      "huge-rule-prompt",
    ]);
  });
});
