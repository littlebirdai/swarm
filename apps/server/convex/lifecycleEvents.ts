import {
  admissionScope,
  type AdmissionScope,
} from "./lib/session-admission.state";
import {
  accessChanges,
  NESTING_ACCESS_FIELDS,
  type AccessChanges,
} from "./lib/nesting-access-flush.state";
// The durable trail of what happened to a session, and who did it.
//
// Convex function logs reach back minutes and the sync log keeps one coalesced
// row per conversation, so a session killed 24 seconds after creation
// (jx7970z, 2026-10-06) left no record of which mutation dismissed it. This
// layer wraps ctx.db for every mutation built from ./functions and writes one
// `conversation_events` row whenever a write CHANGES a lifecycle fact:
//   - a conversation's status, hide stamps, snooze or session_error,
//   - a conversation or managed session deleted,
//   - a pending message ending cancelled, failed or undeliverable.
// Re-asserting a value that is already set writes nothing.
//
// Who asked: a mutation names its surface with noteWriteCause(ctx, "...")
// (dispatch names `web:<action>`, the CLI routes `cli:<verb>`, crons
// `cron:<name>`). A write with no cause keeps the top of its stack instead,
// which names the writing function.

import {
  NESTING_KEY_FIELDS,
  nestingKeyUpdates,
  nestingKeysFor,
  openTurnPersonStarter,
  rekeyNestingDescendants,
} from "./lib/nesting-keys.state";
import { isCounted, sessionTreeLineage } from "./lib/session-nesting.rules";
import { closeTerminalPane } from "./lib/claims";
import { endSessionTyping } from "./lib/participant-type-rungs.state";
import { deleteSessionHeartbeat } from "./lib/sessionHeartbeat";

const LIFECYCLE_FIELDS = [
  "status",
  "inbox_dismissed_at",
  "inbox_killed_at",
  "inbox_stashed_at",
  "inbox_snoozed_until",
  "session_error",
] as const;
const PLACEMENT_FIELDS = ["owner_device_id", "user_id"] as const;
const TERMINAL_PENDING = new Set(["cancelled", "failed", "undeliverable"]);
const CAUSE = Symbol.for("codecast.writeCause");
const MAX_VALUE = 160;

/** Name who is writing, for every lifecycle event this mutation records from here on. */
export function noteWriteCause(ctx: { db: any }, cause: string): void {
  if (ctx?.db && typeof ctx.db === "object" && CAUSE in ctx.db)
    ctx.db[CAUSE] = cause;
}

function short(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE)}…` : text;
}

function writerStack(): string {
  return (new Error().stack ?? "")
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .filter(
      (line) =>
        !/(lifecycleEvents|changeLog|principalViewRevisions|functions)\.(ts|js)/.test(
          line,
        ),
    )
    .slice(0, 4)
    .join(" | ");
}

export function makeLifecycleEventDb(db: any, rawDb: any): any {
  if (typeof rawDb?.normalizeId !== "function") return db;
  const access: AccessChanges = {
    conversations: new Set(),
    roots: new Set(),
    moved: new Set(),
  };
  const accessTables = [
    "session_owners",
    "session_participants",
    "share_redemptions",
    "conversation_read_grants",
  ];
  const admissionWrites = new Map<string, symbol>();

  const withAdmission: AdmissionScope = async (key, perform) => {
    if (admissionWrites.has(key))
      throw new Error("Overlapping session admission");
    const token = Symbol();
    admissionWrites.set(key, token);
    try {
      return await perform();
    } finally {
      if (admissionWrites.get(key) === token) admissionWrites.delete(key);
    }
  };

  function assertAdmission(key: string, pre: any, next: any) {
    if (pre && pre.seat_owner_id !== next.seat_owner_id) {
      throw new Error(
        `A conversation's nesting owner seat is immutable (${key})`,
      );
    }
    if (admissionWrites.delete(key)) return;
    if (
      pre?.owner_device_id !== next.owner_device_id ||
      (!isCounted(pre) && isCounted(next)) ||
      pre?.cloud_placement !== next.cloud_placement
    ) {
      throw new Error(
        `Conversation placement or revival bypassed session admission (${key})`,
      );
    }
  }

  function assertNoDerivedNestingFields(fields: object) {
    if ("nesting_live_root_id" in fields || "live_device_id" in fields)
      throw new Error("Derived nesting key was written directly");
  }

  const tableOf = (id: any, table: string) =>
    !!rawDb.normalizeId(table, String(id));

  const record = async (row: {
    conversation_id: string;
    kind: string;
    changes: Record<string, [string | null, string | null]>;
  }) => {
    const cause: string | undefined = wrapper[CAUSE];
    await rawDb.insert("conversation_events", {
      ...row,
      ts: Date.now(),
      ...(cause ? { cause } : { stack: writerStack() }),
    });
  };

  const conversationChanges = (pre: any, next: any, replace: boolean) => {
    const changes: Record<string, [string | null, string | null]> = {};
    for (const field of LIFECYCLE_FIELDS) {
      if (!replace && !(field in next)) continue;
      const before = short(pre?.[field]);
      const after = short(next[field]);
      if (before !== after) changes[field] = [before, after];
    }
    return changes;
  };

  const placementChanged = (pre: any, next: any, replace: boolean) =>
    PLACEMENT_FIELDS.some(
      (field) =>
        pre?.[field] !== undefined &&
        (replace || field in next) &&
        String(pre[field]) !== String(next[field] ?? ""),
    );

  const endTypingOnChange = async (
    id: any,
    killed: boolean,
    pre: any,
    next: any,
    replace: boolean,
  ) => {
    if (
      pre?.owner_device_id !== undefined &&
      (replace || "owner_device_id" in next) &&
      pre.owner_device_id !== next.owner_device_id
    ) {
      access.moved.add(id);
    }
    if (killed || placementChanged(pre, next ?? {}, replace))
      await endSessionTyping(db, id);
  };

  const wrapper: any = {
    ...db,
    [CAUSE]: undefined as string | undefined,
    [accessChanges]: access,
    [admissionScope]: withAdmission,
    get: (...args: any[]) => db.get(...args),
    query: (...args: any[]) => db.query(...args),
    normalizeId: (...args: any[]) => db.normalizeId(...args),
    async insert(table: string, fields: any) {
      if (table === "run_turn_projections") {
        return db.insert(table, {
          ...fields,
          open_turn_person_starter: openTurnPersonStarter(fields),
        });
      }
      if (table === "conversations") {
        assertNoDerivedNestingFields(fields);
        assertAdmission("insert", null, fields);
        return db.insert(table, {
          ...fields,
          ...(await nestingKeysFor(rawDb, fields)),
        });
      }
      const id = await db.insert(table, fields);
      if (table === "session_owners")
        access.conversations.add(fields.conversation_id);
      return id;
    },
    system: db.system,

    async patch(id: any, fields: any) {
      if (
        tableOf(id, "run_turn_projections") &&
        ("open_turn" in fields || "open_turn_person_starter" in fields)
      ) {
        if (!("open_turn" in fields))
          throw new Error("Derived open turn key was written directly");
        return db.patch(id, {
          ...fields,
          open_turn_person_starter: openTurnPersonStarter(fields),
        });
      }
      if (
        tableOf(id, "conversations") &&
        [
          ...LIFECYCLE_FIELDS,
          ...NESTING_KEY_FIELDS,
          ...NESTING_ACCESS_FIELDS,
          "nesting_live_root_id",
          "live_device_id",
        ].some((f) => f in fields)
      ) {
        assertNoDerivedNestingFields(fields);
        const pre = await db.get(id);
        const next = { ...pre, ...fields };
        assertAdmission(id, pre, next);
        const linked =
          pre &&
          (pre.parent_conversation_id !== next.parent_conversation_id ||
            pre.parent_message_uuid !== next.parent_message_uuid);
        const oldRoot = linked
          ? (await sessionTreeLineage(rawDb, pre)).root._id
          : undefined;
        const accessChanged =
          pre &&
          NESTING_ACCESS_FIELDS.some(
            (field) => field in fields && pre[field] !== next[field],
          );
        if (accessChanged) {
          access.conversations.add(id);
          if (oldRoot) access.roots.add(oldRoot);
        }
        const keysChanged = NESTING_KEY_FIELDS.some(
          (field) => field in fields && pre?.[field] !== next[field],
        );
        const res = await db.patch(
          id,
          keysChanged
            ? { ...fields, ...(await nestingKeyUpdates(rawDb, next)) }
            : fields,
        );
        if (oldRoot) await rekeyNestingDescendants(rawDb, id, oldRoot);
        const changes = conversationChanges(pre, fields, false);
        await endTypingOnChange(
          id,
          !!fields.inbox_killed_at,
          pre,
          fields,
          false,
        );
        if (Object.keys(changes).length)
          await record({
            conversation_id: String(id),
            kind: "lifecycle",
            changes,
          });
        return res;
      }
      if (
        tableOf(id, "pending_messages") &&
        TERMINAL_PENDING.has(fields?.status)
      ) {
        const pre = await db.get(id);
        const res = await db.patch(id, fields);
        if (pre && pre.status !== fields.status && pre.conversation_id) {
          await record({
            conversation_id: String(pre.conversation_id),
            kind: `message_${fields.status}`,
            changes: {
              message: [String(id), short(pre.status)],
              status: [short(pre.status), fields.status],
            },
          });
        }
        return res;
      }
      if (
        (tableOf(id, "session_participants") && "rung" in fields) ||
        (tableOf(id, "session_owners") && "user_id" in fields)
      ) {
        const prior = await db.get(id);
        if (
          prior?.conversation_id &&
          (prior.rung !== fields.rung || prior.user_id !== fields.user_id)
        ) {
          access.conversations.add(prior.conversation_id);
        }
      }
      return db.patch(id, fields);
    },

    async replace(id: any, doc: any) {
      if (tableOf(id, "run_turn_projections")) {
        return db.replace(id, {
          ...doc,
          open_turn_person_starter: openTurnPersonStarter(doc),
        });
      }
      if (!tableOf(id, "conversations")) return db.replace(id, doc);
      assertNoDerivedNestingFields(doc);
      const pre = await db.get(id);
      const linked =
        pre &&
        (pre.parent_conversation_id !== doc.parent_conversation_id ||
          pre.parent_message_uuid !== doc.parent_message_uuid);
      const oldRoot = linked
        ? (await sessionTreeLineage(rawDb, pre)).root._id
        : undefined;
      assertAdmission(id, pre, doc);
      const res = await db.replace(id, {
        ...doc,
        ...(await nestingKeysFor(rawDb, { ...doc, _id: id })),
      });
      if (oldRoot) {
        await rekeyNestingDescendants(rawDb, id, oldRoot);
        access.roots.add(oldRoot);
      }
      if (
        pre &&
        NESTING_ACCESS_FIELDS.some((field) => pre[field] !== doc[field])
      )
        access.conversations.add(id);
      const changes = conversationChanges(pre, doc ?? {}, true);
      await endTypingOnChange(
        id,
        !!(doc?.inbox_killed_at && changes.inbox_killed_at),
        pre,
        doc,
        true,
      );
      if (Object.keys(changes).length)
        await record({
          conversation_id: String(id),
          kind: "lifecycle",
          changes,
        });
      return res;
    },

    async delete(id: any) {
      const conversation = tableOf(id, "conversations");
      const managed = !conversation && tableOf(id, "managed_sessions");
      if (!conversation && !managed) {
        if (accessTables.some((table) => tableOf(id, table))) {
          const prior = await db.get(id);
          if (prior?.conversation_id)
            access.conversations.add(prior.conversation_id);
        }
        return db.delete(id);
      }
      const pre = await db.get(id);
      const oldRoot =
        conversation && pre
          ? (await sessionTreeLineage(rawDb, pre)).root._id
          : undefined;
      const res = await db.delete(id);
      if (oldRoot) await rekeyNestingDescendants(rawDb, id, oldRoot);
      if (managed) {
        await deleteSessionHeartbeat({ db }, id);
        if (pre?.conversation_id)
          await closeTerminalPane(db, pre.conversation_id, id);
      }
      if (conversation) {
        access.conversations.add(id);
        if (oldRoot) access.roots.add(oldRoot);
        await closeTerminalPane(db, id);
        await record({
          conversation_id: String(id),
          kind: "deleted",
          changes: { status: [short(pre?.status), null] },
        });
      } else if (pre?.conversation_id) {
        await record({
          conversation_id: String(pre.conversation_id),
          kind: "managed_session_deleted",
          changes: { session_id: [short(pre.session_id), null] },
        });
      }
      return res;
    },
  };
  return wrapper;
}
