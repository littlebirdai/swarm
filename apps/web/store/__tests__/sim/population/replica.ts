import type { PlatformStoreInternals } from "@platform/engine";
import { getFunctionName } from "convex/server";
import { api } from "@codecast/convex/convex/_generated/api";
import type {
  SimBackend,
  SimClient,
} from "@codecast/convex/convex/simBackend.testing";
import { readScopeHeads } from "../../../../hooks/sync-heads";
import {
  batchGet,
  catchUpScope,
  planFeedApply,
} from "../../../../hooks/use-sync-change-feed";
import { createWindowStore, runInWindow } from "../realm";
import type { Person } from "./model";
import { fixtureId } from "./workload";

export type PopulationMode = "team" | "interest";

export function interestScopesForPerson(person: Person): string[] {
  return [
    `user:${fixtureId("users", person.id)}`,
    ...person.follows.map(
      (project) => `project:${fixtureId("projects", project)}`,
    ),
  ];
}

export function populationReplica(
  backend: SimBackend,
  person: Person,
  options:
    | PopulationMode
    | { mode?: PopulationMode; extraDeniedScopes?: string[] } = "team",
) {
  const mode = typeof options === "string" ? options : (options.mode ?? "team");
  const extraDeniedScopes =
    typeof options === "string" ? [] : (options.extraDeniedScopes ?? []);
  const name = `population-${person.id}`;
  const window = { name, store: createWindowStore(name) };
  const client = backend.clientFor({
    kind: "user",
    userId: fixtureId("users", person.id),
  });
  const subscribedScopes =
    mode === "interest"
      ? [...interestScopesForPerson(person), ...extraDeniedScopes]
      : [
          `user:${fixtureId("users", person.id)}`,
          `team:${fixtureId("teams", 0)}`,
        ];
  const viewer = fixtureId("users", person.id);
  window.store.setState({
    currentUser: { _id: viewer },
    clientStateInitialized: true,
    syncRole: "host",
  } as Parameters<typeof window.store.setState>[0]);
  const baselineCursors = new Map<string, number>();
  const encoder = new TextEncoder();
  const refused = new Set<string>();
  const totals = {
    person: person.id,
    eventsByEntity: {} as Record<string, number>,
    events: 0,
    teamEvents: 0,
    interestEvents: 0,
    bytes: 0,
    rangeBytes: 0,
    taskIdsRefetched: 0,
  };
  const meter = {
    async query(
      ref: Parameters<SimClient["query"]>[0],
      args: Record<string, unknown>,
    ) {
      const result = await client.query(ref, args);
      const bytes = encoder.encode(JSON.stringify(result)).byteLength;
      totals.bytes += bytes;
      const name = getFunctionName(ref);
      if (name === "taskWebList:webGetByIds" && Array.isArray(args.ids))
        totals.taskIdsRefetched += args.ids.length;
      if (name === "syncLog:getRange" || name === "syncLog:scopeSettle") {
        const actions = result.actions ?? [];
        totals.rangeBytes += bytes;
        totals.events += actions.length;
        for (const { entity_type } of actions) {
          totals.eventsByEntity[entity_type] =
            (totals.eventsByEntity[entity_type] ?? 0) + 1;
        }
        const scope = String(args.scope_key);
        if (scope.startsWith("team:")) totals.teamEvents += actions.length;
        else if (!scope.startsWith("user:"))
          totals.interestEvents += actions.length;
      }
      return result;
    },
  };

  return {
    async poll() {
      const reply = await meter.query(api.syncLog.getHeads, {
        scopes: subscribedScopes,
      });
      const { authState, heads } = readScopeHeads(subscribedScopes, reply);
      if (authState !== "authenticated")
        throw new Error("Expected authenticated population heads");
      const returned = new Set(heads.map((h) => h.scope_key));
      for (const requested of subscribedScopes) {
        if (!returned.has(requested)) refused.add(requested);
      }
      await runInWindow(window, async () => {
        const store = window.store.getState() as ReturnType<
          typeof window.store.getState
        > &
          PlatformStoreInternals;
        await store._seedOutboxProtection?.(async () => []);
        const purgedTeams = new Set<string>();
        for (const head of heads) {
          if (mode === "interest") {
            await catchUpScope(meter, head, purgedTeams);
            continue;
          }
          const scope = head.scope_key;
          let from = baselineCursors.get(scope) ?? 0;
          while (from < head.position) {
            const page = await meter.query(api.syncLog.getRange, {
              scope_key: scope,
              from,
            });
            if (!page.actions || page.nextFrom <= from) break;
            const plan = planFeedApply(page.actions);
            for (const key of Object.keys(plan) as (keyof typeof plan)[]) {
              const rows = await batchGet(meter, key, plan[key]);
              const state = window.store.getState();
              if (rows.length) state.syncTable(key, rows, { isDelta: true });
            }
            from = page.nextFrom;
            baselineCursors.set(scope, from);
          }
        }
      });
    },
    result(
      expectedTitles: ReadonlyMap<string, string>,
      expectedDocTitles: ReadonlyMap<string, string>,
      expectedTaskIds?: ReadonlySet<string>,
    ) {
      const { tasks: taskRows, docs } = window.store.getState();
      const tasks = Object.values(taskRows);
      const staleTaskTitles = expectedTaskIds
        ? [...expectedTaskIds].filter(
            (id) => taskRows[id]?.title !== expectedTitles.get(id),
          ).length
        : tasks.filter(
            ({ _id, title }) => expectedTitles.get(String(_id)) !== title,
          ).length;
      const unexpectedTasks = expectedTaskIds
        ? tasks.filter(({ _id }) => !expectedTaskIds.has(String(_id))).length
        : 0;
      return {
        ...totals,
        refusedScopes: refused.size,
        rows: tasks.length,
        staleDocTitles: [...expectedDocTitles].filter(
          ([id, title]) => docs[id]?.title !== title,
        ).length,
        staleTaskTitles,
        unexpectedTasks,
      };
    },
  };
}
