import {
  cloudPlacementNeeded,
  resolveOwnerDevice,
} from "./owner-device-routing.rules";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import {
  assertCanLinkChild,
  assertMachineRoom,
  assertTreeRoom,
  countedTreeRows,
  isCounted,
  isNestingChild,
  nestingOwnerOf,
  sessionTreeLineage,
  SESSION_NESTING_MACHINE_LIMIT,
  SESSION_NESTING_DEPTH_LIMIT,
  SESSION_NESTING_NO_DEVICE,
  SESSION_NESTING_OWNER,
  SESSION_NESTING_TREE_BUSY,
  SESSION_NESTING_TREE_LIMIT,
} from "./session-nesting.rules";

type WriteCtx = Pick<MutationCtx, "db">;
type ConversationFields = Omit<Doc<"conversations">, "_id" | "_creationTime">;
type ConversationPatch = Partial<ConversationFields>;

type PatchIntent = {
  kind: "patch";
  patch: ConversationPatch;
  requireDevice?: boolean;
};
const routeNonce = Symbol("admissionRoute");
export type AdmissionRoute = {
  readonly conversationId: Id<"conversations">;
  readonly device: string | undefined;
  readonly [routeNonce]: true;
};
type Routing = { projectPath?: string | null; gitRoot?: string | null };
type RouteIntent = { kind: "route"; target?: string; routing: Routing };
type CloudRouteIntent = {
  kind: "route-cloud";
  callerUserId?: Id<"users"> | null;
  runnerUserId: Id<"users">;
  conversation: Doc<"conversations">;
  target?: string | null;
  paths: Array<string | null | undefined>;
};
type CloudRoute = string | null;

type AdmissionIntent =
  | { kind: "link"; parent: Doc<"conversations">; patch: ConversationPatch }
  | {
      kind: "spawn" | "place" | "report";
      fields: ConversationFields;
      target?: string;
    }
  | {
      kind:
        | "send"
        | "start"
        | "revive"
        | "unpark"
        | "promotion"
        | "claim"
        | "report"
        | "place"
        | "move";
      target?: string;
      patch?: ConversationPatch;
      checkOnly?: boolean;
      requireDevice?: boolean;
      routing?: Routing;
      route?: AdmissionRoute;
      confirmPlacement?: boolean;
      freshPlacement?: AdmissionGrant;
    };

export const admissionScope = Symbol("sessionAdmissionScope");

export type AdmissionScope = <Result>(
  write: "insert" | Id<"conversations">,
  perform: () => Promise<Result>,
) => Promise<Result>;

function admittedWrite<Result>(
  ctx: WriteCtx,
  write: "insert" | Id<"conversations">,
  perform: () => Promise<Result>,
): Promise<Result> {
  const scope = (
    ctx.db as WriteCtx["db"] & { [admissionScope]?: AdmissionScope }
  )[admissionScope];
  return scope ? scope(write, perform) : perform();
}

const admissionNonce: unique symbol = Symbol("admission");
const freshRootPlacements = new WeakSet<AdmissionGrant>();
export type AdmissionGrant = {
  readonly conversationId: Id<"conversations">;
  readonly device: string | undefined;
  readonly [admissionNonce]: () => void;
};

function grantFor(
  conversationId: Id<"conversations">,
  device: string | undefined,
): AdmissionGrant {
  let consumed = false;
  return {
    conversationId,
    device,
    [admissionNonce]() {
      if (consumed) throw new Error("Session admission grant was already used");
      consumed = true;
    },
  };
}

type StartCommand = Omit<
  Doc<"daemon_commands">,
  "_id" | "_creationTime" | "command" | "target_device_id"
> & {
  conversation_id: Id<"conversations">;
  command: "start_session" | "resume_session" | "fork_session";
};

export function insertAdmittedStartCommand(
  ctx: WriteCtx,
  grant: AdmissionGrant,
  command: StartCommand,
) {
  const { conversation_id, ...fields } = command;
  if (
    conversation_id !== grant.conversationId ||
    !fields.args ||
    JSON.parse(fields.args).conversation_id !== grant.conversationId
  ) {
    throw new Error("Session admission grant belongs to another conversation");
  }
  grant[admissionNonce]();
  return ctx.db.insert("daemon_commands", {
    ...fields,
    target_device_id: grant.device,
  });
}

export function patchConversationAdmission(
  ctx: WriteCtx,
  id: Id<"conversations">,
  patch: ConversationPatch,
) {
  return admittedWrite(ctx, id, () => ctx.db.patch(id, patch));
}

function insertAdmittedConversation(ctx: WriteCtx, fields: ConversationFields) {
  return admittedWrite(ctx, "insert", () =>
    ctx.db.insert("conversations", fields),
  );
}

export function isAdmissionRefusal(error: unknown) {
  return (
    error instanceof Error &&
    [
      SESSION_NESTING_MACHINE_LIMIT,
      SESSION_NESTING_DEPTH_LIMIT,
      SESSION_NESTING_NO_DEVICE,
      SESSION_NESTING_OWNER,
      SESSION_NESTING_TREE_BUSY,
      SESSION_NESTING_TREE_LIMIT,
    ].some((code) => error.message.startsWith(code))
  );
}

function noDevice(message: string): never {
  throw new Error(`${SESSION_NESTING_NO_DEVICE}: ${message}`);
}

type AdmissionRow = Pick<Doc<"conversations">, "_id"> | null;

function couldRevive(patch: ConversationPatch) {
  return (
    patch.status === "active" ||
    "parent_conversation_id" in patch ||
    "parent_message_uuid" in patch ||
    (
      [
        "inbox_killed_at",
        "inbox_closed_at",
        "inbox_dismissed_at",
        "cloud_placement",
      ] as const
    ).some((field) => field in patch && patch[field] === undefined)
  );
}

export function admitLiveOnDevice(
  ctx: WriteCtx,
  row: AdmissionRow,
  intent: CloudRouteIntent,
): Promise<CloudRoute>;
export function admitLiveOnDevice(
  ctx: WriteCtx,
  row: AdmissionRow,
  intent: PatchIntent,
): Promise<void>;
export function admitLiveOnDevice(
  ctx: WriteCtx,
  row: AdmissionRow,
  intent: RouteIntent,
): Promise<AdmissionRoute>;
export function admitLiveOnDevice(
  ctx: WriteCtx,
  row: AdmissionRow,
  intent: AdmissionIntent,
): Promise<AdmissionGrant>;
export async function admitLiveOnDevice(
  ctx: WriteCtx,
  row: AdmissionRow,
  intent: PatchIntent | AdmissionIntent | RouteIntent | CloudRouteIntent,
): Promise<AdmissionGrant | AdmissionRoute | CloudRoute | void> {
  if (intent.kind === "route-cloud") {
    if (isNestingChild(intent.conversation)) return null;
    const device = await cloudPlacementNeeded(ctx, {
      callerUserId: intent.callerUserId,
      runnerUserId: intent.runnerUserId,
      conv: intent.conversation,
      targetDeviceId: intent.target,
      paths: intent.paths,
    });
    return device?.device_id ?? null;
  }
  if ("fields" in intent) {
    const fields = intent.fields;
    const parent =
      isNestingChild(fields) && fields.parent_conversation_id
        ? await ctx.db.get(fields.parent_conversation_id)
        : null;
    let device = intent.target;
    if (parent) {
      if (nestingOwnerOf(fields) !== nestingOwnerOf(parent)) {
        throw new Error(
          `${SESSION_NESTING_OWNER}: Parent and child have different nesting owners`,
        );
      }
      const { root } = await assertCanLinkChild(
        ctx,
        parent,
        null,
        isCounted(fields),
      );
      const pin = root.owner_device_id;
      if (intent.kind !== "report") {
        if (!pin || (device && device !== pin))
          noDevice("The tree has no matching device");
        const registered = await ctx.db
          .query("devices")
          .withIndex("by_device_id", (q) => q.eq("device_id", pin))
          .first();
        if (!registered) noDevice("The tree's device was removed");
        device = pin;
      } else {
        device = pin;
      }
    } else if (isNestingChild(fields) && intent.kind !== "report") {
      noDevice("The nesting parent is missing");
    }
    if (!parent && intent.kind === "spawn") {
      const requested = device;
      const registered =
        requested &&
        (await ctx.db
          .query("devices")
          .withIndex("by_user_device", (q) =>
            q.eq("user_id", fields.user_id).eq("device_id", requested),
          )
          .first());
      if (!registered) {
        device =
          (await resolveOwnerDevice(ctx, fields.user_id, {
            projectPath: fields.project_path,
            gitRoot: fields.git_root,
          })) ?? undefined;
      }
      if (!device) noDevice("The session has no device");
    }
    if (device && intent.kind === "spawn" && isCounted(fields)) {
      await assertMachineRoom(ctx, device);
    }
    const { owner_device_id: _previousDevice, ...insertFields } = fields;
    const id = await insertAdmittedConversation(ctx, {
      ...insertFields,
      ...(device ? { owner_device_id: device } : {}),
    });
    const grant = grantFor(id, device);
    if (
      intent.kind === "place" &&
      !fields.parent_conversation_id &&
      !fields.forked_from &&
      isCounted(fields)
    ) {
      freshRootPlacements.add(grant);
    }
    return grant;
  }

  if (!row) throw new Error("Session not found");
  if (intent.kind === "patch") {
    if ("owner_device_id" in intent.patch)
      throw new Error("A placement intent is required");
    if (!couldRevive(intent.patch)) {
      await patchConversationAdmission(ctx, row._id, intent.patch);
      return;
    }
  }
  const fresh = await ctx.db.get(row._id);
  if (!fresh) throw new Error("Session not found");
  if (intent.kind === "route") {
    const nested = isNestingChild(fresh);
    const device = nested
      ? (await sessionTreeLineage(ctx.db, fresh)).root.owner_device_id
      : fresh.owner_device_id && !intent.target
        ? fresh.owner_device_id
        : ((await resolveOwnerDevice(ctx, fresh.user_id, {
            ...intent.routing,
            ownerDeviceId: fresh.owner_device_id,
            targetDeviceId: intent.target,
          })) ?? undefined);
    if (nested && intent.target && intent.target !== device)
      noDevice("The tree is pinned to another device");
    return { conversationId: fresh._id, device, [routeNonce]: true };
  }
  const metadataOnly =
    (intent.kind === "patch" || intent.kind === "send") &&
    !intent.requireDevice;
  if (intent.kind === "patch") {
    if (
      (!isCounted(fresh) && isCounted({ ...fresh, ...intent.patch })) ||
      (fresh.cloud_placement === "pending" &&
        "cloud_placement" in intent.patch &&
        intent.patch.cloud_placement === undefined)
    ) {
      intent = {
        kind: fresh.cloud_placement === "pending" ? "unpark" : "revive",
        patch: intent.patch,
      };
    } else {
      await patchConversationAdmission(ctx, fresh._id, intent.patch);
      return;
    }
  }
  if (intent.kind === "link") {
    const { root } = await assertCanLinkChild(ctx, intent.parent, fresh);
    const currentRoot = (await sessionTreeLineage(ctx.db, fresh)).root;
    const tree = await countedTreeRows(ctx.db, currentRoot._id);
    const device = root.owner_device_id;
    await patchConversationAdmission(ctx, fresh._id, {
      ...intent.patch,
      parent_conversation_id: intent.parent._id,
      ...(fresh.parent_message_uuid !== undefined
        ? { parent_message_uuid: undefined }
        : {}),
      ...(isCounted({
        ...fresh,
        ...intent.patch,
        parent_conversation_id: intent.parent._id,
        parent_message_uuid: undefined,
      }) && fresh.owner_device_id !== device
        ? { owner_device_id: device }
        : {}),
    });
    for (const child of tree) {
      if (
        child.parent_conversation_id === fresh._id &&
        child.owner_device_id !== device
      ) {
        await patchConversationAdmission(ctx, child._id, {
          owner_device_id: device,
        });
      }
    }
    return grantFor(fresh._id, device);
  }
  const patch: ConversationPatch =
    intent.kind === "start" &&
    !isCounted(fresh) &&
    fresh.cloud_placement !== "pending"
      ? {
          status: "active",
          inbox_dismissed_at: undefined,
          inbox_killed_at: undefined,
          ...intent.patch,
        }
      : (intent.patch ?? {});
  const nested = isNestingChild(fresh);
  const freshStandalone =
    intent.kind === "start" &&
    !nested &&
    intent.freshPlacement?.conversationId === fresh._id &&
    freshRootPlacements.has(intent.freshPlacement);
  const hasNestingChild = () =>
    ctx.db
      .query("conversations")
      .withIndex("by_parent_conversation_id", (q) =>
        q.eq("parent_conversation_id", fresh._id),
      )
      .filter((q) => q.eq(q.field("parent_message_uuid"), undefined))
      .first();
  if (intent.kind === "claim" || intent.kind === "report") {
    if (fresh.owner_device_id && fresh.owner_device_id !== intent.target)
      noDevice("The session is pinned to another device");
    if (!fresh.owner_device_id && (nested || (await hasNestingChild())))
      noDevice("A nesting child cannot be adopted");
    if (intent.checkOnly) return grantFor(fresh._id, fresh.owner_device_id);
    if (!fresh.owner_device_id && intent.target) {
      await patchConversationAdmission(ctx, fresh._id, {
        ...patch,
        owner_device_id: intent.target,
      });
    } else if (Object.keys(patch).length > 0) {
      await patchConversationAdmission(ctx, fresh._id, patch);
    }
    return grantFor(fresh._id, fresh.owner_device_id ?? intent.target);
  }

  const { root } = await sessionTreeLineage(ctx.db, fresh);
  const device = nested
    ? root.owner_device_id
    : intent.kind === "move" ||
        intent.kind === "start" ||
        intent.kind === "place" ||
        intent.kind === "unpark"
      ? intent.route?.conversationId === fresh._id
        ? intent.route.device
        : intent.routing && (intent.target || !fresh.owner_device_id)
          ? ((await resolveOwnerDevice(ctx, fresh.user_id, {
              ...intent.routing,
              ownerDeviceId: fresh.owner_device_id,
              targetDeviceId: intent.target,
            })) ?? undefined)
          : (intent.target ?? fresh.owner_device_id)
      : (fresh.owner_device_id ??
        (intent.kind === "revive" || intent.kind === "send"
          ? ((await resolveOwnerDevice(ctx, fresh.user_id, {
              projectPath: fresh.project_path,
              gitRoot: fresh.git_root,
            })) ?? undefined)
          : undefined));
  if (nested && intent.target && intent.target !== device)
    noDevice("The tree is pinned to another device");
  const descendants = await countedTreeRows(ctx.db, root._id);
  if (intent.kind === "move") {
    if (
      nested ||
      (patch.user_id &&
        patch.user_id !== fresh.user_id &&
        (await hasNestingChild()))
    ) {
      noDevice("A nesting session cannot move to that device");
    }
    if (descendants.length) {
      throw new Error(
        `${SESSION_NESTING_TREE_BUSY}: Stop the live descendants before moving the root`,
      );
    }
    if (fresh.inbox_killed_at !== undefined)
      noDevice("A killed session cannot move");
  }
  if (
    !device &&
    (nested ||
      descendants.length ||
      (!freshStandalone && (!metadataOnly || fresh.execution_protocol_state)) ||
      (await hasNestingChild()))
  ) {
    noDevice("The session has no device");
  }
  if (
    device &&
    (nested || intent.kind === "move" || intent.kind === "unpark")
  ) {
    const registered = await ctx.db
      .query("devices")
      .withIndex("by_device_id", (q) => q.eq("device_id", device))
      .first();
    if (!registered) noDevice("The session's device was removed");
  }
  const next = { ...fresh, ...patch, owner_device_id: device };
  if (intent.kind !== "place") {
    if (intent.kind !== "move" && !isCounted(fresh) && isCounted(next)) {
      assertTreeRoom(root, descendants, 1);
    }
    if (
      device &&
      !freshStandalone &&
      (isCounted(next) || intent.kind === "move" || intent.kind === "start")
    ) {
      await assertMachineRoom(
        ctx,
        device,
        fresh._id,
        intent.kind === "promotion",
      );
    }
  }
  const stampPin =
    fresh.owner_device_id !== device ||
    (intent.kind === "start" &&
      intent.confirmPlacement &&
      device !== undefined);
  if (!intent.checkOnly && (stampPin || Object.keys(patch).length)) {
    await patchConversationAdmission(ctx, fresh._id, {
      ...patch,
      ...(stampPin ? { owner_device_id: device } : {}),
    });
  }
  if (!intent.checkOnly && freshStandalone && intent.freshPlacement) {
    freshRootPlacements.delete(intent.freshPlacement);
    intent.freshPlacement[admissionNonce]();
  }
  return grantFor(fresh._id, device);
}
