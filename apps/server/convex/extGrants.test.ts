import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

const EXT = "acme.board";
const CARDS = {
  name: "cards",
  prefix: "card",
  home: "workspace",
  fields: { lane: { type: "enum", options: ["todo", "done"] } },
  index: ["lane"],
};

async function seed() {
  const t = serverTest();
  const ids = await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "ext-grants");
    const admin = await rows.user({ name: "Admin" });
    const member = await rows.user({ name: "Member" });
    const outsider = await rows.user({ name: "Outsider" });
    const team = await rows.team({ name: "Team" });
    const adminMembership = await rows.membership(admin, team, {
      role: "admin",
    });
    const memberMembership = await rows.membership(member, team);
    const adminB = await rows.user({ name: "Admin B" });
    await rows.membership(adminB, team, { role: "admin" });
    await rows.device(adminB, { device_id: "admin-b-mac" });
    await rows.device(member, { device_id: "member-mac" });
    await rows.device(admin, { device_id: "admin-mac" });
    return {
      admin,
      adminB,
      member,
      outsider,
      team,
      adminMembership,
      memberMembership,
    };
  });
  return { t, ...ids, teamWs: `team:${ids.team}` };
}

async function authorityKinds(t: ReturnType<typeof serverTest>) {
  return t.run(async (ctx) =>
    (await ctx.db.query("authority_events").collect()).map((e) => ({
      kind: e.kind,
      actor: e.actor_user_id,
      role_id: e.role_id,
      after: (e.detail.after as { state?: string } | undefined)?.state,
    })),
  );
}

async function grantRow(t: ReturnType<typeof serverTest>, workspace: string) {
  return t.run(async (ctx) =>
    ctx.db
      .query("ext_grants")
      .withIndex("by_workspace_extension", (q) =>
        q.eq("workspace", workspace).eq("extension_id", EXT),
      )
      .unique(),
  );
}

describe("extension grants in a personal workspace", () => {
  test("the owner drives the whole lifecycle and each step is audited in the same transaction", async () => {
    const { t, member, outsider } = await seed();
    const ws = `user:${member}`;
    const me = asUser(t, member);
    const target = { workspace: ws, extension_id: EXT };

    await me.mutation(api.extGrants.requestInstall, {
      ...target,
      version_range: "^1.0.0",
      capabilities: ["read:ext.cards", "write:ext.cards"],
      collections: [CARDS],
    });
    expect((await grantRow(t, ws))?.state).toBe("requested");
    expect((await grantRow(t, ws))?.capabilities).toEqual([]);

    await me.mutation(api.extGrants.approveGrant, {
      ...target,
      capabilities: ["read:ext.cards", "write:ext.cards"],
    });
    const granted = await grantRow(t, ws);
    expect(granted?.state).toBe("granted");
    expect(granted?.capabilities).toEqual([
      "read:ext.cards",
      "write:ext.cards",
    ]);
    expect(granted?.granted_by).toBe(member);

    await me.mutation(api.extGrants.updateGrantCapabilities, {
      ...target,
      capabilities: ["read:ext.cards"],
    });
    expect((await grantRow(t, ws))?.capabilities).toEqual(["read:ext.cards"]);
    await me.mutation(api.extGrants.suspendGrant, target);
    expect((await grantRow(t, ws))?.state).toBe("suspended");
    await me.mutation(api.extGrants.resumeGrant, target);
    expect((await grantRow(t, ws))?.state).toBe("granted");
    await me.mutation(api.extGrants.revokeGrant, target);
    const revoked = await grantRow(t, ws);
    expect(revoked?.state).toBe("revoked");
    expect(revoked?.capabilities).toEqual([]);
    expect(revoked?.revoked_at).toBeNumber();

    await expect(
      me.mutation(api.extGrants.resumeGrant, target),
    ).rejects.toThrow("Cannot resume an extension grant that is revoked");
    await expect(
      me.mutation(api.extGrants.updateGrantCapabilities, {
        ...target,
        capabilities: ["read:ext.cards"],
      }),
    ).rejects.toThrow("Cannot update_capabilities");

    await me.mutation(api.extGrants.uninstallGrant, target);
    expect((await grantRow(t, ws))?.state).toBe("uninstalled");

    expect(await authorityKinds(t)).toEqual([
      {
        kind: "ext_grant_requested",
        actor: member,
        role_id: EXT,
        after: "requested",
      },
      {
        kind: "ext_grant_changed",
        actor: member,
        role_id: EXT,
        after: "granted",
      },
      {
        kind: "ext_grant_changed",
        actor: member,
        role_id: EXT,
        after: "granted",
      },
      {
        kind: "ext_grant_changed",
        actor: member,
        role_id: EXT,
        after: "suspended",
      },
      {
        kind: "ext_grant_changed",
        actor: member,
        role_id: EXT,
        after: "granted",
      },
      {
        kind: "ext_grant_revoked",
        actor: member,
        role_id: EXT,
        after: "revoked",
      },
      {
        kind: "ext_grant_revoked",
        actor: member,
        role_id: EXT,
        after: "uninstalled",
      },
    ]);

    await expect(
      asUser(t, outsider).mutation(api.extGrants.requestInstall, {
        ...target,
        version_range: "^1",
        capabilities: [],
      }),
    ).rejects.toThrow("Only a member of the workspace");
    expect(
      await asUser(t, outsider).query(api.extGrants.getGrant, target),
    ).toBeNull();
  });

  test("a refused transition writes neither the grant nor an audit row", async () => {
    const { t, member } = await seed();
    const target = { workspace: `user:${member}`, extension_id: EXT };
    await expect(
      asUser(t, member).mutation(api.extGrants.approveGrant, {
        ...target,
        capabilities: ["read:ext.cards"],
      }),
    ).rejects.toThrow(
      "Cannot approve_grant an extension grant that is uninstalled",
    );
    expect(await grantRow(t, target.workspace)).toBeNull();
    expect(await authorityKinds(t)).toEqual([]);
  });

  test("wildcards and malformed collections are refused at request time", async () => {
    const { t, member } = await seed();
    const me = asUser(t, member);
    const target = { workspace: `user:${member}`, extension_id: EXT };
    await expect(
      me.mutation(api.extGrants.requestInstall, {
        ...target,
        version_range: "^1",
        capabilities: ["read:*"],
      }),
    ).rejects.toThrow("wildcards are not allowed");
    await expect(
      me.mutation(api.extGrants.requestInstall, {
        ...target,
        version_range: "^1",
        capabilities: [],
        collections: [{ ...CARDS, prefix: "ct" }],
      }),
    ).rejects.toThrow("prefix codecast already uses");
    expect(await grantRow(t, target.workspace)).toBeNull();
  });
});

describe("extension grants in a team workspace", () => {
  test("a member may request but only an admin may approve", async () => {
    const { t, admin, member, teamWs } = await seed();
    const target = { workspace: teamWs, extension_id: EXT };
    await asUser(t, member).mutation(api.extGrants.requestInstall, {
      ...target,
      version_range: "^1",
      capabilities: ["read:ext.cards"],
      collections: [CARDS],
    });
    await expect(
      asUser(t, member).mutation(api.extGrants.approveGrant, {
        ...target,
        capabilities: ["read:ext.cards"],
      }),
    ).rejects.toThrow("Only a team admin may grant");
    expect((await grantRow(t, teamWs))?.state).toBe("requested");
    await asUser(t, admin).mutation(api.extGrants.approveGrant, {
      ...target,
      capabilities: ["read:ext.cards"],
    });
    expect((await grantRow(t, teamWs))?.state).toBe("granted");
    for (const fn of [
      api.extGrants.suspendGrant,
      api.extGrants.revokeGrant,
      api.extGrants.uninstallGrant,
    ])
      await expect(asUser(t, member).mutation(fn, target)).rejects.toThrow(
        "Only a team admin",
      );
    const listed = await asUser(t, member).query(
      api.extGrants.listWorkspaceGrants,
      { workspace: teamWs },
    );
    expect(listed.map((g) => g.state)).toEqual(["granted"]);
  });

  test("a removed admin loses grant authority and read access at once", async () => {
    const { t, admin, member, teamWs, adminMembership } = await seed();
    const target = { workspace: teamWs, extension_id: EXT };
    await asUser(t, member).mutation(api.extGrants.requestInstall, {
      ...target,
      version_range: "^1",
      capabilities: ["read:ext.cards"],
    });
    await t.run(async (ctx) => ctx.db.delete(adminMembership));
    await expect(
      asUser(t, admin).mutation(api.extGrants.approveGrant, {
        ...target,
        capabilities: ["read:ext.cards"],
      }),
    ).rejects.toThrow("Only a team admin");
    expect(
      await asUser(t, admin).query(api.extGrants.getGrant, target),
    ).toBeNull();
    expect(
      await asUser(t, admin).query(api.extGrants.listWorkspaceGrants, {
        workspace: teamWs,
      }),
    ).toEqual([]);
  });

  test("host.unrestricted needs the owner of the bound machine, even for an admin", async () => {
    const { t, admin, member, teamWs } = await seed();
    const target = { workspace: teamWs, extension_id: EXT };
    await asUser(t, member).mutation(api.extGrants.requestInstall, {
      ...target,
      version_range: "^1",
      capabilities: ["host.unrestricted"],
    });
    await expect(
      asUser(t, admin).mutation(api.extGrants.approveGrant, {
        ...target,
        capabilities: ["host.unrestricted"],
      }),
    ).rejects.toThrow("Missing capability: host.unrestricted");
    await expect(
      asUser(t, admin).mutation(api.extGrants.approveGrant, {
        ...target,
        machine_id: "member-mac",
        capabilities: ["host.unrestricted"],
      }),
    ).rejects.toThrow("Missing capability: host.unrestricted");
    expect((await grantRow(t, teamWs))?.state).toBe("requested");
    await asUser(t, admin).mutation(api.extGrants.approveGrant, {
      ...target,
      machine_id: "admin-mac",
      capabilities: ["host.unrestricted"],
    });
    const row = await grantRow(t, teamWs);
    expect(row?.state).toBe("granted");
    expect(row?.machine_id).toBe("admin-mac");
    expect(row?.granted_by_machine_owner).toBe(true);
  });

  test("a revoked team grant must be requested and approved again", async () => {
    const { t, admin, member, teamWs } = await seed();
    const target = { workspace: teamWs, extension_id: EXT };
    const request = () =>
      asUser(t, member).mutation(api.extGrants.requestInstall, {
        ...target,
        version_range: "^1",
        capabilities: ["read:ext.cards"],
      });
    await request();
    await asUser(t, admin).mutation(api.extGrants.approveGrant, {
      ...target,
      capabilities: ["read:ext.cards"],
    });
    await asUser(t, admin).mutation(api.extGrants.revokeGrant, target);
    await expect(
      asUser(t, admin).mutation(api.extGrants.resumeGrant, target),
    ).rejects.toThrow("revoked");
    await request();
    expect((await grantRow(t, teamWs))?.state).toBe("requested");
    expect((await grantRow(t, teamWs))?.capabilities).toEqual([]);
    await asUser(t, admin).mutation(api.extGrants.approveGrant, {
      ...target,
      capabilities: ["read:ext.cards"],
    });
    expect((await grantRow(t, teamWs))?.state).toBe("granted");
    const kinds = (await authorityKinds(t)).map((e) => e.kind);
    expect(kinds).toEqual([
      "ext_grant_requested",
      "ext_grant_changed",
      "ext_grant_revoked",
      "ext_grant_requested",
      "ext_grant_changed",
    ]);
    const workspaces = await t.run(async (ctx) =>
      (await ctx.db.query("authority_events").collect()).map(
        (e) => e.workspace,
      ),
    );
    expect(new Set(workspaces)).toEqual(new Set([teamWs]));
  });
});

describe("host.unrestricted cannot be borrowed by another admin", () => {
  async function boundGrant() {
    const s = await seed();
    const target = { workspace: s.teamWs, extension_id: EXT };
    await asUser(s.t, s.member).mutation(api.extGrants.requestInstall, {
      ...target,
      version_range: "^1",
      capabilities: ["host.unrestricted"],
    });
    await asUser(s.t, s.admin).mutation(api.extGrants.approveGrant, {
      ...target,
      capabilities: ["host.unrestricted"],
      machine_id: "admin-mac",
    });
    return { ...s, target };
  }

  test("an update by another admin does not inherit the machine owner flag", async () => {
    const { t, adminB, teamWs, target } = await boundGrant();
    await expect(
      asUser(t, adminB).mutation(api.extGrants.updateGrantCapabilities, {
        ...target,
        capabilities: ["host.unrestricted", "sessions.send"],
      }),
    ).rejects.toThrow("Missing capability: host.unrestricted");
    await expect(
      asUser(t, adminB).mutation(api.extGrants.updateGrantCapabilities, {
        ...target,
        capabilities: ["host.unrestricted"],
        machine_id: "admin-mac",
      }),
    ).rejects.toThrow("Missing capability: host.unrestricted");
    const row = await grantRow(t, teamWs);
    expect(row?.capabilities).toEqual(["host.unrestricted"]);
    expect(row?.granted_by_machine_owner).toBe(true);
  });

  test("a suspended host.unrestricted grant resumes only for the machine owner", async () => {
    const { t, admin, adminB, teamWs, target } = await boundGrant();
    await asUser(t, adminB).mutation(api.extGrants.suspendGrant, target);
    await expect(
      asUser(t, adminB).mutation(api.extGrants.resumeGrant, target),
    ).rejects.toThrow("Missing capability: host.unrestricted");
    expect((await grantRow(t, teamWs))?.state).toBe("suspended");
    await asUser(t, admin).mutation(api.extGrants.resumeGrant, target);
    expect((await grantRow(t, teamWs))?.state).toBe("granted");
  });
});

describe("approve grants exactly the list the admin names", () => {
  test("a request replaced before approval cannot widen the grant", async () => {
    const { t, admin, member, teamWs } = await seed();
    const target = { workspace: teamWs, extension_id: EXT };
    await asUser(t, member).mutation(api.extGrants.requestInstall, {
      ...target,
      version_range: "^1",
      capabilities: ["read:ext.cards"],
    });
    await asUser(t, member).mutation(api.extGrants.requestInstall, {
      ...target,
      version_range: "^1",
      capabilities: ["read:ext.cards", "sessions.start", "secret:TOKEN"],
    });
    await asUser(t, admin).mutation(api.extGrants.approveGrant, {
      ...target,
      capabilities: ["read:ext.cards"],
    });
    expect((await grantRow(t, teamWs))?.capabilities).toEqual([
      "read:ext.cards",
    ]);
    const requested = await t.run(async (ctx) =>
      (await ctx.db.query("authority_events").collect())
        .filter((e) => e.kind === "ext_grant_requested")
        .map(
          (e) =>
            (e.detail.after as { requested_capabilities?: string[] })
              .requested_capabilities,
        ),
    );
    expect(requested).toEqual([
      ["read:ext.cards"],
      ["read:ext.cards", "secret:TOKEN", "sessions.start"],
    ]);
  });
});

test("the CLI lists and moves grants only in the workspace it names explicitly", async () => {
  const t = serverTest();
  const token = "c".repeat(64);
  const { member, team } = await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "ext-grants-cli");
    const member = await rows.user({ name: "Member" });
    const team = await rows.team({ name: "Team" });
    await rows.membership(member, team);
    await rows.token(member, token);
    return { member, team };
  });
  expect(
    await t.query(api.extGrants.cliListGrants, { api_token: token }),
  ).toEqual({ error: "name a workspace: --team or personal" });
  await asUser(t, member).mutation(api.extGrants.requestInstall, {
    workspace: `user:${member}`,
    extension_id: "pager",
    version_range: ">=0",
    capabilities: ["net:https://api.pager.test"],
  });
  expect(
    await t.mutation(api.extGrants.cliMoveGrant, {
      api_token: token,
      personal: true,
      extension_id: "pager",
      move: "approve",
    }),
  ).toEqual({
    error:
      "approve names the capabilities it grants (--capability, or --no-capabilities)",
  });
  await asUser(t, member).mutation(api.extGrants.requestInstall, {
    workspace: `user:${member}`,
    extension_id: "pager",
    version_range: ">=0",
    capabilities: ["net:https://api.pager.test", "sessions.start"],
  });
  const approved = await t.mutation(api.extGrants.cliMoveGrant, {
    api_token: token,
    personal: true,
    extension_id: "pager",
    move: "approve",
    capabilities: ["net:https://api.pager.test"],
  });
  expect(approved).toMatchObject({
    workspace: `user:${member}`,
    state: "granted",
    capabilities: ["net:https://api.pager.test"],
  });
  for (const [move, state] of [
    ["suspend", "suspended"],
    ["resume", "granted"],
    ["revoke", "revoked"],
  ] as const)
    expect(
      await t.mutation(api.extGrants.cliMoveGrant, {
        api_token: token,
        personal: true,
        extension_id: "pager",
        move,
      }),
    ).toMatchObject({ state });
  const personal = await t.query(api.extGrants.cliListGrants, {
    api_token: token,
    personal: true,
  });
  expect(personal).toMatchObject({
    workspace: `user:${member}`,
    grants: [{ extension_id: "pager", state: "revoked", capabilities: [] }],
  });
  expect(
    await t.query(api.extGrants.cliListGrants, {
      api_token: token,
      team_id: team,
    }),
  ).toEqual({ workspace: `team:${team}`, grants: [] });
  expect(
    await t.mutation(api.extGrants.cliMoveGrant, {
      api_token: token,
      team_id: team,
      extension_id: "pager",
      move: "suspend",
    }),
  ).toMatchObject({ error: expect.any(String) });
  expect(
    await t.query(api.extGrants.cliListGrants, {
      api_token: "x".repeat(64),
      personal: true,
    }),
  ).toEqual({ error: "Unauthorized" });
});
