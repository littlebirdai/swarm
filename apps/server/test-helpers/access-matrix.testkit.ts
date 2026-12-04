import type { TestConvex } from "convex-test";
import type schema from "../convex/schema";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { makeChangeTrackedDb } from "../convex/changeLog";
import { makeSyncAckCollector } from "../convex/lib/sync-log.state";
import { seedMatrixExtRows } from "./ext-rows-matrix.testkit";

export type AccessMatrixIds = Awaited<ReturnType<typeof seedAccessMatrix>>;
export type Who = "owner" | "teammate" | "stranger" | "removed" | "outsider";
export const WHO: Who[] = [
  "owner",
  "teammate",
  "stranger",
  "removed",
  "outsider",
];

export async function seedAccessMatrix(t: TestConvex<typeof schema>) {
  return await t.run(async (raw) => {
    const db = makeChangeTrackedDb(raw.db, makeSyncAckCollector());
    const now = Date.now();
    const user = (name: string) => db.insert("users", { name });
    const owner = await user("Owner");
    const teammate = await user("Teammate");
    const stranger = await user("Stranger");
    const removed = await user("Removed");
    const outsider = await user("Outsider");
    const T = await db.insert("teams", {
      name: "T",
      created_at: now,
      invite_code: "t",
    });
    const O = await db.insert("teams", {
      name: "O",
      created_at: now,
      invite_code: "o",
    });
    const join = (
      user_id: Id<"users">,
      team_id: Id<"teams">,
      role: Doc<"team_memberships">["role"] = "member",
    ) =>
      db.insert("team_memberships", { user_id, team_id, role, joined_at: now });
    await join(owner, T, "admin");
    await join(teammate, T);
    await join(stranger, O, "admin");
    await db.delete(await join(removed, T));

    // One row per placement, per table.
    const placements: Record<
      "team" | "private" | "personal" | "other",
      { user_id: Id<"users">; team_id?: Id<"teams">; workspace: string }
    > = {
      team: { user_id: owner, team_id: T, workspace: `team:${T}` },
      private: { user_id: owner, team_id: T, workspace: `user:${owner}` },
      personal: { user_id: owner, workspace: `user:${owner}` },
      other: { user_id: stranger, team_id: O, workspace: `team:${O}` },
    };
    let n = 0;
    const base = (place: string) => ({
      title: `${place} row`,
      created_at: now,
      updated_at: now,
    });
    const rows: Record<string, Record<string, string>> = {
      tasks: {},
      docs: {},
      plans: {},
      projects: {},
      liveFlows: {},
      sessionFlows: {},
      flowMaps: {},
      teamKitItems: {},
      opsGroups: {},
      opsEvents: {},
      opsReplays: {},
      teamDeploys: {},
      pipelines: {},
      checkouts: {},
      messageFeed: {},
      workflowRuns: {},
      envStandings: {},
    };
    const groupRefs: Record<string, string> = {};
    for (const [place, p] of Object.entries(placements)) {
      rows.tasks[place] = await db.insert("tasks", {
        ...p,
        ...base(place),
        short_id: `ct-${++n}`,
        task_type: "task",
        priority: "medium",
        source: "human",
        status: "open",
      });
      rows.docs[place] = await db.insert("docs", {
        ...p,
        ...base(place),
        content: "body",
        doc_type: "note",
        source: "human",
      });
      rows.plans[place] = await db.insert("plans", {
        ...p,
        ...base(place),
        short_id: `pl-${++n}`,
        status: "active",
        source: "human",
      });
      rows.projects[place] = await db.insert("projects", {
        ...p,
        ...base(place),
        status: "active",
      });
      const workflow_id = await db.insert("workflows", {
        ...p,
        name: `${place} flow`,
        slug: `${place}-flow`,
        nodes: [],
        edges: [],
        created_at: now,
        updated_at: now,
      } as any);
      const run = await db.insert("workflow_runs", {
        ...p,
        workflow_id,
        workflow_name: `${place} flow`,
        status: "completed",
        node_statuses: [],
        created_at: now,
        updated_at: now,
      } as any);
      rows.workflowRuns[place] = run;
      rows.sessionFlows[place] = await db.insert("session_flows", {
        ...p,
        graph_hash: `g-${place}`,
        from: "graph",
        name: `${place} flow`,
        source: "",
        nodes: [],
        edges: [],
        file: "flow.swarm",
        files: [],
        graph_nodes: [],
        first_run_id: run,
        last_run_at: now,
        created_at: now,
      });
      // A live flow is a team's (createLiveFlowCore); the private one is the row its access rule must refuse.
      if (place !== "personal")
        rows.liveFlows[place] = await db.insert("live_flows", {
          ...p,
          workflow_id,
          on: false,
          changed_by: p.user_id,
          changed_at: now,
          created_at: now,
        });
      // A flow map is one per workspace, so the private and personal placements share one.
      if (place !== "private") rows.flowMaps[place] = p.workspace;
      // A goal naming one env: its standing's id is the goal's workspace and the env.
      const env = `acme/${place}`;
      await db.insert("initiatives", {
        ...p,
        ...base(place),
        short_id: `in-${++n}`,
        status: "active",
        project_ids: [],
        health: "none",
        envs: [{ env, level: "L0" }],
      } as any);
      rows.envStandings[place] = `${p.workspace}|${env}`;
      rows.teamKitItems[place] = await db.insert("team_kit_items", {
        slug: `authored/${p.user_id}/skill/${place}-kit`,
        ...(p.team_id ? { team_id: p.team_id } : {}),
        workspace: p.workspace,
        kind: "skill",
        name: `${place}-kit`,
        author_user_id: p.user_id,
        current_version: 1,
        current_hash: `h-${place}`,
        surfaces: [],
        created_at: now,
        updated_at: now,
      } as any);
    }
    // A session per placement, each with one typed prompt: the message feed's rows.
    // Sessions keep their own visibility axis, so private is a team-routed, unshared one.
    for (const [place, p] of Object.entries(placements)) {
      const conversation_id = await db.insert("conversations", {
        user_id: p.user_id,
        ...(p.team_id ? { team_id: p.team_id } : {}),
        is_private: place === "private" || place === "personal",
        agent_type: "claude_code",
        session_id: `s-${place}`,
        started_at: now,
        updated_at: now,
        message_count: 1,
        status: "active",
      } as any);
      rows.messageFeed[place] = await db.insert("messages", {
        conversation_id,
        message_uuid: `m-${place}`,
        role: "user",
        content: `${place} prompt`,
        timestamp: now,
      } as any);
    }
    // Ops rows carry only a workspace key, so the private placement is a second personal row.
    for (const [place, p] of Object.entries(placements)) {
      const ws = { workspace: p.workspace };
      const source_id = await db.insert("event_sources", {
        ...ws,
        owner_user_id: p.user_id,
        short_id: `src-${++n}`,
        provider: "sdk",
        name: `${place}-src`,
        promote: [],
        status: "active",
        created_at: now,
        updated_at: now,
      } as any);
      const short_id = `eg-${++n}`;
      const group = await db.insert("event_groups", {
        ...ws,
        source_id,
        short_id,
        kind: "error",
        fingerprint: `fp-${place}`,
        title: `boom ${place}`,
        status: "open",
        first_seen: now - 60_000,
        last_seen: now,
        count: 1,
        buckets: [],
        updated_at: now,
      } as any);
      rows.opsGroups[place] = group;
      groupRefs[place] = short_id;
      rows.opsEvents[place] = await db.insert("external_events", {
        ...ws,
        ...(p.team_id ? { team_id: p.team_id } : {}),
        source: "codecast",
        kind: "new",
        title: `boom ${place}`,
        source_id,
        group_id: group,
        dedupe_key: `ev-${place}`,
        created_at: now - 1_000,
      } as any);
      rows.opsReplays[place] = await db.insert("replays", {
        ...ws,
        source_id,
        short_id: `rp-${++n}`,
        provider: "sdk",
        external_id: `ext-${place}`,
        started_at: now - 5_000,
        counts: { clicks: 0, errors: 0, failed_requests: 0 },
        group_ids: [],
        chunk_keys: [],
        created_at: now,
        updated_at: now,
      } as any);
      if (place === "team" || place === "other") {
        await db.insert("deploy_targets", {
          workspace: p.workspace,
          repository: "acme/app",
          name: "web",
          runs: "push",
          live: { kind: "marker" },
          policy: "press",
          paths: [],
          publisher_user_id: p.user_id,
          published_at: now,
          updated_at: now,
        } as any);
        const repository = `acme/${place}-app`;
        const lane = {
          slug: "change",
          label: "Change",
          base: "change",
          file: null,
          removed: [],
          graph: { nodes: [], edges: [] },
          stations: [],
        };
        rows.pipelines[place] = await db.insert("pipelines", {
          workspace: p.workspace,
          repository,
          change: lane,
          release: { ...lane, slug: "line-deploy", targets: [] },
          hash: place,
          publisher_user_id: p.user_id,
          published_at: now,
          updated_at: now,
        } as any);
        rows.checkouts[place] = await db.insert("checkouts", {
          workspace: p.workspace,
          repository,
          device_id: `dev-${place}`,
          path: `/work/${place}`,
          report: {
            level: { state: "off", reason: "test" },
            uncommitted: {
              total: 0,
              sessions: [],
              unattributed: [],
              unattributed_more: 0,
            },
          },
          hash: place,
          reporter_user_id: p.user_id,
          reported_at: now,
          updated_at: now,
        } as any);
        rows.teamDeploys[place] = await db.insert("deploys", {
          short_id: `dp-${++n}`,
          workspace: p.workspace,
          target: "web",
          repository: "acme/app",
          status: "live",
          trigger: "person",
          source: "test",
          event_ids: [],
          carries: [],
          created_at: now,
          updated_at: now,
        } as any);
      }
    }
    rows.extRows = await seedMatrixExtRows(db, placements, owner, now);
    return {
      owner,
      teammate,
      stranger,
      removed,
      outsider,
      T,
      O,
      rows,
      groupRefs,
    };
  });
}
