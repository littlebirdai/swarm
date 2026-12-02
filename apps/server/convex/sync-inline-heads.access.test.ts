import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { dirScopeKey, userScopeKey } from "./lib/sync-log.state";
import { INLINE_RANGE_SPAN } from "./lib/sync-range.reads";
import { seedAccessMatrix, WHO } from "../test-helpers/access-matrix.testkit";

describe("getHeads inline entries across the access matrix", () => {
  test("every inline entry projects exactly as getRange does for the same identity and cursor", async () => {
    const t = convexTest(schema, allModules);
    const ids = await seedAccessMatrix(t);
    const scopes = [
      dirScopeKey(ids.T),
      dirScopeKey(ids.O),
      ...WHO.map((w) => userScopeKey(ids[w])),
    ];
    let inlined = 0;
    for (const who of WHO) {
      const as = t.withIdentity({ subject: ids[who] });
      const plain: any = await as.query(api.syncLog.getHeads, { scopes });
      expect(plain.e).toBeUndefined();
      for (let span = 1; span <= INLINE_RANGE_SPAN + 1; span++) {
        const from = plain.h.map((head: [number, number] | null) =>
          head ? Math.max(0, head[0] - span) : null,
        );
        const reply: any = await as.query(api.syncLog.getHeads, {
          scopes,
          from,
        });
        for (let i = 0; i < scopes.length; i++) {
          const inline = reply.e[i];
          if (from[i] === null) {
            expect(inline).toBeNull();
            continue;
          }
          const range: any = await as.query(api.syncLog.getRange, {
            scope_key: scopes[i],
            from: from[i],
            limit: 1000,
            cargo: true,
          });
          expect(range.authorized).not.toBe(false);
          if (inline === null) continue;
          inlined++;
          expect(inline).toEqual({
            from: from[i],
            nextFrom: range.nextFrom,
            actions: range.actions,
          });
        }
      }
    }
    expect(inlined).toBeGreaterThan(0);
  });

  test("a scope the caller does not hold carries no head and no entries", async () => {
    const t = convexTest(schema, allModules);
    const ids = await seedAccessMatrix(t);
    const reply: any = await t
      .withIdentity({ subject: ids.removed })
      .query(api.syncLog.getHeads, {
        scopes: [dirScopeKey(ids.T), userScopeKey(ids.owner)],
        from: [0, 0],
      });
    expect(reply.h).toEqual([null, null]);
    expect(reply.e).toEqual([null, null]);
  });
});
