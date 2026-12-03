import { describe, expect, test } from "bun:test";
import { makeChangeTrackedDb } from "./changeLog";
import {
  dirScopeKey,
  makeSyncAckCollector,
  userScopeKey,
} from "./lib/sync-log.state";
import {
  INLINE_RANGE_MAX_BYTES,
  INLINE_RANGE_SPAN,
  readInlineRange,
  readRangePage,
} from "./lib/sync-range.reads";
import { withSyncStore } from "../test-helpers/syncLog.testkit";
import { countDatabaseReads } from "../test-helpers/database.testkit";

const tracked = (db: any) => makeChangeTrackedDb(db, makeSyncAckCollector());

async function headOf(
  head: (scope: string) => Promise<{ position: number; floor: number } | null>,
  scope: string,
) {
  const row = await head(scope);
  return { position: row?.position ?? 0, floor: row?.floor ?? 0 };
}

describe("readInlineRange", () => {
  test("a single small edit is carried whole, equal to the range page", async () => {
    await withSyncStore(async ({ db, head, users, rowsFor }) => {
      const scope = userScopeKey(users.one);
      await rowsFor(tracked(db)).task(users.one, {
        workspace: `user:${users.one}`,
        title: "ship",
      });
      const viewer = {
        userId: users.one,
        heldKeys: new Set([`user:${users.one}`]),
      };
      const inline = await readInlineRange(
        db,
        scope,
        0,
        await headOf(head, scope),
        viewer,
      );
      const page = await readRangePage(db, scope, 0, 500, viewer, {
        cargo: true,
      });
      expect(inline).toEqual({
        from: 0,
        nextFrom: page.nextFrom,
        actions: page.actions,
      });
      expect(inline?.actions[0].patch).toMatchObject({ title: "ship" });
    });
  });

  test("a private row routed to a shared scope reaches a teammate as a bare delete", async () => {
    await withSyncStore(async ({ db, head, users, teams, rowsFor }) => {
      const scope = dirScopeKey(teams.shared);
      const id = await rowsFor(tracked(db)).task(users.one, {
        team_id: teams.shared,
        workspace: `team:${teams.shared}`,
        title: "secret",
      });
      await tracked(db).patch(id, { workspace: `user:${users.one}` });
      const teammate = {
        userId: users.seven,
        heldKeys: new Set([`user:${users.seven}`, `team:${teams.shared}`]),
      };
      const inline = await readInlineRange(
        db,
        scope,
        0,
        await headOf(head, scope),
        teammate,
      );
      const page = await readRangePage(db, scope, 0, 500, teammate, {
        cargo: true,
      });
      expect(inline?.actions).toEqual(page.actions);
      expect(inline?.actions).toEqual([
        {
          position: page.nextFrom,
          entity_type: "tasks",
          entity_id: String(id),
          op: "delete",
        },
      ]);
      expect(JSON.stringify(inline)).not.toContain("secret");
    });
  });

  test("an edit over the byte cap is left to the range read", async () => {
    await withSyncStore(async ({ db, head, users, rowsFor }) => {
      const scope = userScopeKey(users.one);
      await rowsFor(tracked(db)).task(users.one, {
        workspace: `user:${users.one}`,
        description: "x".repeat(INLINE_RANGE_MAX_BYTES),
      });
      const viewer = {
        userId: users.one,
        heldKeys: new Set([`user:${users.one}`]),
      };
      expect(
        await readInlineRange(db, scope, 0, await headOf(head, scope), viewer),
      ).toBeNull();
      const page = await readRangePage(db, scope, 0, 500, viewer, {
        cargo: true,
      });
      expect(page.actions).toHaveLength(1);
      expect(page.actions[0].patch?.description).toHaveLength(
        INLINE_RANGE_MAX_BYTES,
      );
    });
  });

  test("a gap wider than the span, a cursor at the head, and a cursor under the floor carry nothing", async () => {
    await withSyncStore(async ({ db, head, users, rowsFor }) => {
      const scope = userScopeKey(users.one);
      for (let i = 0; i <= INLINE_RANGE_SPAN; i++)
        await rowsFor(tracked(db)).task(users.one, {
          workspace: `user:${users.one}`,
          title: `t${i}`,
        });
      const viewer = {
        userId: users.one,
        heldKeys: new Set([`user:${users.one}`]),
      };
      const current = await headOf(head, scope);
      expect(current.position).toBe(INLINE_RANGE_SPAN + 1);
      expect(await readInlineRange(db, scope, 0, current, viewer)).toBeNull();
      expect(
        await readInlineRange(db, scope, current.position, current, viewer),
      ).toBeNull();
      expect(
        await readInlineRange(
          db,
          scope,
          1,
          { position: current.position, floor: 2 },
          viewer,
        ),
      ).toBeNull();
      expect(
        (await readInlineRange(db, scope, 1, current, viewer))?.actions,
      ).toHaveLength(INLINE_RANGE_SPAN);
    });
  });

  test("the inline read reuses the head it was handed", async () => {
    await withSyncStore(async ({ db, head, users, rowsFor }) => {
      const scope = userScopeKey(users.one);
      await rowsFor(tracked(db)).task(users.one, {
        workspace: `user:${users.one}`,
        title: "ship",
      });
      const current = await headOf(head, scope);
      const { db: counted, reads } = countDatabaseReads(db);
      const inline = await readInlineRange(counted, scope, 0, current, {
        userId: users.one,
        heldKeys: new Set([`user:${users.one}`]),
      });
      expect(inline?.actions).toHaveLength(1);
      expect(reads).not.toContain("sync_heads");
    });
  });
});
