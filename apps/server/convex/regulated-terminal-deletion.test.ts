import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  conversation,
  deletionOf,
  drain,
  row,
  setup,
} from "../test-helpers/regulated-deletion.testkit";
import { purgeAccountPass } from "./accountDelete";

setDefaultTimeout(240_000);

async function terminalBinding(
  t: any,
  conv: Id<"conversations">,
  owner: Id<"users">,
  watcher: Id<"users">,
  team: Id<"teams">,
  shareFields: Record<string, unknown> = {},
): Promise<Id<"terminal_watch_shares">> {
  return t.run(async (ctx: any) => {
    const made = new Map<string, any>();
    const share = await row(
      ctx,
      "terminal_watch_shares",
      {
        conversation_id: conv,
        team_id: team,
        owner_id: owner,
        bound_at: 1,
        ...shareFields,
      },
      made,
    );
    const later = Date.now() + 60_000;
    await row(
      ctx,
      "terminal_watch_viewers",
      { share, user_id: watcher, expires_at: later, revoked: false },
      made,
    );
    await row(
      ctx,
      "terminal_watch_screens",
      { share, expires_at: later, requested_at: 1 },
      made,
    );
    return share;
  });
}

const terminalCounts = (d: any) => ({
  shares: d.counts.terminal_watch_shares ?? 0,
  viewers: d.counts.terminal_watch_viewers ?? 0,
  screens: d.counts.terminal_watch_screens ?? 0,
});

describe("terminal watch rows in a regulated delete", () => {
  test("a team destroy counts the live binding a member watches on an admin's session", async () => {
    const { t, admin, member, teamA, as } = await setup();
    const conv = await conversation(t, admin, teamA);
    await terminalBinding(t, conv, admin, member, teamA);
    await as(admin).mutation(api.regulatedDeletion.destroyTeam, {
      team_id: teamA,
      confirm_name: "Acme Health",
    });
    const d = await drain(t, deletionOf("team", String(teamA)));
    expect(terminalCounts(d)).toEqual({ shares: 1, viewers: 1, screens: 1 });
  });

  test("a team destroy counts the binding of a subagent that the kill of its active lead reaches", async () => {
    const { t, admin, member, teamA, as } = await setup();
    const lead = await conversation(t, admin, teamA, { status: "active" });
    const child = await conversation(t, admin, teamA, {
      status: "active",
      is_subagent: true,
      parent_conversation_id: lead,
    });
    await terminalBinding(t, child, admin, member, teamA);
    await as(admin).mutation(api.regulatedDeletion.destroyTeam, {
      team_id: teamA,
      confirm_name: "Acme Health",
    });
    const d = await drain(t, deletionOf("team", String(teamA)));
    expect(terminalCounts(d)).toEqual({ shares: 1, viewers: 1, screens: 1 });
  });

  test("a team destroy counts the binding of an anchor session that the retire kills", async () => {
    const { t, admin, member, teamA, as } = await setup();
    const conv = await conversation(t, admin, teamA, { status: "active" });
    await t.run((ctx: any) =>
      row(
        ctx,
        "anchors",
        { team_id: teamA, conversation_id: conv, status: "active" },
        new Map(),
      ),
    );
    await terminalBinding(t, conv, admin, member, teamA);
    await as(admin).mutation(api.regulatedDeletion.destroyTeam, {
      team_id: teamA,
      confirm_name: "Acme Health",
    });
    const d = await drain(t, deletionOf("team", String(teamA)));
    expect(terminalCounts(d)).toEqual({ shares: 1, viewers: 1, screens: 1 });
  });

  test("a team destroy counts the rows that a viewer's leave and the expiry sweep would delete before the first pass", async () => {
    const { t, admin, member, teamA, as } = await setup();
    for (let c = 0; c < 12; c++) {
      const conv = await conversation(t, admin, teamA);
      await t.run(async (ctx: any) => {
        for (let m = 0; m < 10; m++)
          await row(ctx, "messages", { conversation_id: conv }, new Map());
      });
    }
    const conv = await conversation(t, admin, teamA);
    const share = await terminalBinding(t, conv, admin, member, teamA, {
      bind_expires_at: 1,
    });
    await as(admin).mutation(api.regulatedDeletion.destroyTeam, {
      team_id: teamA,
      confirm_name: "Acme Health",
    });
    await as(member).mutation(api.terminalWatch.leave, {
      conversation_id: conv,
      share,
    });
    await t.mutation(internal.terminalWatch.pruneExpired, {});
    const d = await drain(t, deletionOf("team", String(teamA)));
    expect(d.passes).toBeGreaterThan(1);
    expect(terminalCounts(d)).toEqual({ shares: 1, viewers: 1, screens: 1 });
  });

  test("a session delete counts the binding of a teammate that the kill takes down", async () => {
    const { t, admin, member, teamA, as } = await setup();
    const lead = await conversation(t, member, teamA, { status: "active" });
    const teammate = await conversation(t, member, teamA, {
      status: "active",
      agent_team_name: "crew",
      agent_name: "builder",
      spawned_by_conversation_id: lead,
    });
    await terminalBinding(t, teammate, member, admin, teamA);
    await as(admin).mutation(api.sessionDelete.deleteSession, {
      conversation_id: lead,
    });
    const d = await drain(t, deletionOf("session", String(lead)));
    expect(await t.run((ctx: any) => ctx.db.get(teammate))).not.toBeNull();
    expect(terminalCounts(d)).toEqual({ shares: 1, viewers: 1, screens: 1 });
  });

  test("a session delete counts the bindings of the session and of the subagent it removes", async () => {
    const { t, admin, member, teamA, as } = await setup();
    const lead = await conversation(t, member, teamA, { status: "active" });
    const child = await conversation(t, member, teamA, {
      status: "active",
      is_subagent: true,
      parent_conversation_id: lead,
    });
    await terminalBinding(t, lead, member, admin, teamA);
    await terminalBinding(t, child, member, admin, teamA);
    await as(admin).mutation(api.sessionDelete.deleteSession, {
      conversation_id: lead,
    });
    const d = await drain(t, deletionOf("session", String(lead)));
    expect(await t.run((ctx: any) => ctx.db.get(child))).toBeNull();
    expect(terminalCounts(d)).toEqual({ shares: 2, viewers: 2, screens: 2 });
  });

  test("an owner cannot delete a session of a team whose regulated destroy is running, and its binding stays for the delete to count", async () => {
    const { t, admin, member, teamA, as } = await setup();
    const conv = await conversation(t, member, teamA);
    await terminalBinding(t, conv, member, admin, teamA);
    await as(admin).mutation(api.regulatedDeletion.destroyTeam, {
      team_id: teamA,
      confirm_name: "Acme Health",
    });
    await expect(
      as(member).mutation(api.sessionDelete.deleteSession, {
        conversation_id: conv,
      }),
    ).rejects.toThrow(/being deleted/);
    await t.mutation(internal.sessionDelete.purgeConversationRows, {
      conversation_id: String(conv),
    });
    const d = await drain(t, deletionOf("team", String(teamA)));
    expect(terminalCounts(d)).toEqual({ shares: 1, viewers: 1, screens: 1 });
  });

  test("an account delete passes the bindings that a running team destroy holds", async () => {
    const { t, admin, member, teamA, as } = await setup();
    for (let c = 0; c < 20; c++)
      await terminalBinding(
        t,
        await conversation(t, member, teamA),
        member,
        admin,
        teamA,
      );
    await as(admin).mutation(api.regulatedDeletion.destroyTeam, {
      team_id: teamA,
      confirm_name: "Acme Health",
    });
    let passes = 0;
    while (
      passes < 10 &&
      (await t.run((ctx: any) => purgeAccountPass(ctx, member)))
    )
      passes++;
    expect(await t.run((ctx: any) => ctx.db.get(member))).toBeNull();
    const d = await drain(t, deletionOf("team", String(teamA)));
    expect(terminalCounts(d)).toEqual({ shares: 20, viewers: 20, screens: 20 });
  });
});

describe("terminal watch rows in a plain team delete", () => {
  test("ending the memberships deletes the team's bindings at once", async () => {
    const { t, plainAdmin, plainMember, plain, as } = await setup();
    const conv = await conversation(t, plainMember, plain);
    const share = await terminalBinding(
      t,
      conv,
      plainMember,
      plainAdmin,
      plain,
    );
    await as(plainAdmin).mutation(api.teams.deleteTeam, {
      team_id: plain,
      confirm_name: "Plain Co",
    });
    expect(await t.run((ctx: any) => ctx.db.get(share))).toBeNull();
  });
});
