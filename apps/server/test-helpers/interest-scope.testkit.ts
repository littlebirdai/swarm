import type { Id } from "../convex/_generated/dataModel";
import { asUser, serverTest } from "./database.testkit";
import { fixtureRows } from "./rows.testkit";

export type Fixture = Awaited<ReturnType<typeof seed>>;

export async function seed() {
  const t = serverTest();
  const ids = await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "interest-scope-sync-trace");
    const owner = await rows.user({ name: "Owner" });
    const teammate = await rows.user({ name: "Teammate" });
    const outsider = await rows.user({ name: "Outsider" });
    const team = await rows.team({ name: "Team", features: { chat: true } });
    await rows.membership(owner, team, { role: "admin" });
    await rows.membership(teammate, team);
    const workspace = `team:${team}`;
    const project = (title: string) =>
      ctx.db.insert("projects", {
        user_id: owner,
        team_id: team,
        workspace,
        home_scope: `dir:${team}`,
        title,
        status: "active",
        created_at: 1,
        updated_at: 1,
      });
    const other = await project("Other");
    const main = await project("Main");
    const home = (pid: Id<"projects">) => ({
      team_id: team,
      workspace,
      project_id: pid,
      home_scope: `project:${pid}`,
    });
    const early = await rows.task(owner, home(other));
    const tasks = [];
    for (let i = 0; i < 6; i++) tasks.push(await rows.task(owner, home(main)));
    const docs = [];
    for (let i = 0; i < 130; i++) docs.push(await rows.doc(owner, home(main)));
    const plans = [];
    for (let i = 0; i < 5; i++) plans.push(await rows.plan(owner, home(main)));
    const conversation = await rows.conversation(owner);
    const personalTask = await rows.task(owner, {
      workspace: `user:${owner}`,
      home_scope: `user:${owner}`,
    });
    const teammateTask = await rows.task(teammate, home(main));
    const dirDoc = await rows.doc(owner, {
      team_id: team,
      workspace,
      home_scope: `dir:${team}`,
    });
    const channel = await ctx.db.insert("chat_channels", {
      team_id: team,
      name: "general",
      kind: "public",
      workspace,
      created_by: owner,
      created_at: 1,
      updated_at: 1,
    });
    const token = "trace-token";
    await rows.token(owner, token);
    return {
      owner,
      teammate,
      outsider,
      team,
      main,
      other,
      early,
      tasks,
      docs,
      plans,
      conversation,
      personalTask,
      teammateTask,
      dirDoc,
      channel,
      token,
    };
  });
  return {
    t,
    ...ids,
    as: asUser(t, ids.owner),
    asTeammate: asUser(t, ids.teammate),
  };
}

export const scopeOf = (f: Fixture) => `project:${f.main}`;

export const request = (scope_key: string) => ({
  scope_key,
  v: 1,
  attempt: "test.1",
});
