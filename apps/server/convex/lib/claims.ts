import type { Doc, Id } from "../_generated/dataModel";
import type {
  DatabaseReader,
  DatabaseWriter,
  MutationCtx,
} from "../_generated/server";

type TaskResource = { kind: "task"; id: Id<"tasks"> };
type ClaimKey =
  | { kind: "steer" | "terminal"; id: Id<"conversations"> }
  | TaskResource;
type SteerResource = { kind: "steer"; id: Id<"conversations"> };
type TerminalResource = {
  kind: "terminal";
  id: Id<"conversations">;
  paneInstance: number;
};

export type ClaimResource = SteerResource | TerminalResource | TaskResource;
export type TerminalAccess = Pick<
  NonNullable<Doc<"claims">["terminal"]>,
  "viewer" | "participant"
>;

type ClaimRequest = { requestId: string; expectedToken: number };
type TaskRequest = {
  purpose?: string;
  conversationId?: Id<"conversations">;
};
type SteerRequest =
  | { steering: { mode: "lone" } }
  | (ClaimRequest & {
      steering:
        | { mode: "second_request"; requester: Id<"users"> }
        | { mode: "contested" };
    });

export type CallerAuthorizedClaim = { holder: Id<"users">; now?: number } & (
  | (SteerResource & SteerRequest)
  | (TerminalResource & ClaimRequest & TerminalAccess)
  | (TaskResource & ClaimRequest & TaskRequest)
);

export type CallerAuthorizedClaimUse = {
  resource: ClaimResource;
  holder: Id<"users">;
  token: number;
  conversationId?: Id<"conversations">;
  now?: number;
};

export type CallerAuthorizedRevocation = {
  resource: ClaimResource;
  targetHolder: Id<"users">;
  token: number;
  now?: number;
};

export async function deviceHasFencedTerminal(
  ctx: { db: DatabaseReader },
  device: Id<"devices">,
) {
  return !!(await ctx.db
    .query("claims")
    .withIndex("by_live_terminal_device", (q) =>
      q
        .eq("terminal.device", device)
        .eq("terminal.open", true)
        .gt("terminal.live_until", Date.now()),
    )
    .first());
}

export async function usesFencedTerminal(
  ctx: { db: DatabaseReader },
  user: Id<"users">,
  deviceId: string,
) {
  const device = await ctx.db
    .query("devices")
    .withIndex("by_user_device", (q) =>
      q.eq("user_id", user).eq("device_id", deviceId),
    )
    .first();
  return !!device && (await deviceHasFencedTerminal(ctx, device._id));
}

export const TASK_LEASE_MS = 5 * 60_000;
const LEASE_MS = {
  steer: 30_000,
  terminal: 20_000,
  task: TASK_LEASE_MS,
} as const;

type Lease = { status: "held"; token: number; remainingMs: number };
type Refusal = {
  status: "free" | "stale_token" | "wrong_holder" | "expired" | "wrong_pane";
};
type ClaimResult =
  | Lease
  | {
      status:
        | "lone"
        | "inactive_request"
        | "token_exhausted"
        | "invalid_request"
        | "invalid_pane"
        | "wrong_pane";
    }
  | { status: "stale_request" | "pane_changed"; currentToken: number }
  | { status: "busy"; remainingMs: number };

export function findClaim(db: DatabaseReader, resource: ClaimKey) {
  if (resource.kind === "task") {
    return db
      .query("claims")
      .withIndex("by_task_kind", (q) =>
        q.eq("task_id", resource.id).eq("kind", "task"),
      )
      .unique();
  }
  return db
    .query("claims")
    .withIndex("by_conversation_kind", (q) =>
      q.eq("conversation_id", resource.id).eq("kind", resource.kind),
    )
    .unique();
}

export function takeoverForTurn(
  row: Doc<"claims"> | null,
  run: number,
  turn: { id: string; start_event_seq?: number },
) {
  const takeover = row?.takeover;
  if (
    takeover?.run === run &&
    takeover.turn === turn.id &&
    takeover.start_event_seq === turn.start_event_seq
  )
    return takeover;
}

export async function grantSteerTakeover(
  ctx: Pick<MutationCtx, "db">,
  row: Id<"claims">,
  takeover: NonNullable<Doc<"claims">["takeover"]> & { owner: Id<"users"> },
  now: number,
) {
  const prior = await ctx.db.get(row);
  if (prior) await recordLeaseEnd(ctx.db, prior, now);
  await ctx.db.patch(row, {
    holder: takeover.owner,
    token: takeover.new_baton_token,
    lease_until: now + LEASE_MS.steer,
    request_id: undefined,
    request_holder: undefined,
    takeover,
  });
}

type TerminalState = NonNullable<Doc<"claims">["terminal"]>;

export function nextTerminalControl(terminal: TerminalState): TerminalState {
  return {
    ...terminal,
    sequence: terminal.sequence + 1,
    ack_sequence: undefined,
    pending_input: undefined,
    viewer: undefined,
    participant: undefined,
  };
}

export function terminalPaneIsLive(terminal: TerminalState, now = Date.now()) {
  return terminal.open && (terminal.live_until ?? 0) > now;
}

async function leaseParticipant(db: DatabaseReader, row: Doc<"claims">) {
  if (row.kind === "terminal")
    return row.terminal?.participant
      ? await db.get(row.terminal.participant)
      : null;
  if (row.kind !== "steer" || !row.conversation_id || !row.holder) return null;
  const conversationId = row.conversation_id;
  const holder = row.holder;
  return db
    .query("session_participants")
    .withIndex("by_conversation_user", (q) =>
      q.eq("conversation_id", conversationId).eq("user_id", holder),
    )
    .unique();
}

export async function recordLeaseEnd(
  db: DatabaseWriter,
  row: Doc<"claims">,
  now: number,
) {
  if (!row.holder || row.kind === "task") return;
  const participant = await leaseParticipant(db, row);
  const rung = row.kind === "terminal" ? "type" : "drive";
  const endedAt = Math.min(row.lease_until, now);
  if (
    participant?.user_id === row.holder &&
    participant.rung === rung &&
    (participant.active_at ?? 0) < endedAt
  )
    await db.patch(participant._id, { active_at: endedAt });
}

export async function clearClaim(
  ctx: Pick<MutationCtx, "db">,
  row: Doc<"claims">,
) {
  const now = Date.now();
  await recordLeaseEnd(ctx.db, row, now);
  await ctx.db.patch(row._id, {
    holder: undefined,
    lease_until: 0,
    ...(row.purpose !== undefined ? { purpose: undefined } : {}),
    ...(row.task !== undefined ? { task: undefined } : {}),
    ...(row.terminal && {
      terminal: { ...nextTerminalControl(row.terminal), ended_at: now },
    }),
  });
}

export const clearTerminalClaim = clearClaim;

export async function closeTerminalPane(
  db: DatabaseWriter,
  id: Id<"conversations">,
  session?: Id<"managed_sessions">,
) {
  const row = await findClaim(db, { kind: "terminal", id });
  if (!row?.terminal?.open || (session && row.terminal.session !== session))
    return;
  await recordLeaseEnd(db, row, Date.now());
  await db.patch(row._id, {
    holder: undefined,
    lease_until: 0,
    terminal: {
      ...nextTerminalControl(row.terminal),
      open: false,
      live_until: undefined,
      ended_at: row.holder ? Date.now() : row.terminal.ended_at,
    },
  });
}

function isValidPaneInstance(instance: number): boolean {
  return Number.isSafeInteger(instance) && instance > 0;
}

export async function readClaimToken(
  db: DatabaseReader,
  resource: ClaimKey,
): Promise<number> {
  return (await findClaim(db, resource))?.token ?? 0;
}

export async function claim(
  ctx: Pick<MutationCtx, "db">,
  input: CallerAuthorizedClaim,
): Promise<ClaimResult> {
  const row = await findClaim(ctx.db, input);
  const now = input.now ?? Date.now();
  const currentToken = row?.token ?? 0;
  const remainingMs = row?.holder === undefined ? 0 : row.lease_until - now;
  const held = { status: "held", token: currentToken, remainingMs } as const;
  const busy = { status: "busy", remainingMs } as const;

  const turnRight =
    remainingMs <= 0
      ? ({ status: "lone" } as const)
      : row?.holder === input.holder
        ? held
        : busy;
  if (!("requestId" in input)) return turnRight;
  if (!input.requestId) return { status: "invalid_request" };
  if (input.kind === "terminal" && !isValidPaneInstance(input.paneInstance))
    return { status: "invalid_pane" };

  const currentPane = row?.pane_instance ?? 0;
  const pane = input.kind === "terminal" ? input.paneInstance : 0;
  if (pane < currentPane) return { status: "wrong_pane" };
  const newPane = row !== null && pane > currentPane;
  const stale = { status: "stale_request", currentToken } as const;
  if (row?.request_id === input.requestId) {
    if (
      row.request_holder !== input.holder ||
      (input.kind === "task" &&
        (row.task?.conversation_id ?? undefined) !==
          (input.conversationId ?? undefined))
    )
      return stale;
    return remainingMs > 0 && !newPane ? held : { status: "inactive_request" };
  }
  if (
    input.kind === "steer" &&
    input.steering.mode === "second_request" &&
    input.steering.requester === input.holder
  )
    return turnRight;
  if (input.expectedToken !== currentToken) return stale;

  if (newPane) {
    await recordLeaseEnd(ctx.db, row, now);
    await ctx.db.patch(row._id, {
      pane_instance: pane,
      holder: undefined,
      lease_until: 0,
      request_id: input.requestId,
      request_holder: input.holder,
      ...(row.terminal && {
        terminal: {
          ...nextTerminalControl(row.terminal),
          open: false,
          live_until: undefined,
          ended_at: now,
        },
      }),
    });
    return { status: "pane_changed", currentToken };
  }
  if (remainingMs > 0) return busy;
  if (currentToken === Number.MAX_SAFE_INTEGER)
    return { status: "token_exhausted" };

  const duration = LEASE_MS[input.kind];
  const lease = {
    holder: input.holder,
    token: currentToken + 1,
    lease_until: now + duration,
    request_id: input.requestId,
    request_holder: input.holder,
  };
  if (row) {
    if (row.holder !== input.holder) await recordLeaseEnd(ctx.db, row, now);
    await ctx.db.patch(row._id, {
      ...lease,
      ...(input.kind === "task" && {
        purpose: input.purpose,
        task: input.conversationId
          ? { conversation_id: input.conversationId }
          : undefined,
      }),
      ...(row.terminal && {
        terminal: {
          ...nextTerminalControl(row.terminal),
          viewer: input.kind === "terminal" ? input.viewer : undefined,
          participant:
            input.kind === "terminal" ? input.participant : undefined,
          started_at: now,
          ended_at: undefined,
        },
      }),
    });
  } else if (input.kind === "task") {
    await ctx.db.insert("claims", {
      ...lease,
      task_id: input.id,
      kind: input.kind,
      ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
      ...(input.conversationId !== undefined
        ? { task: { conversation_id: input.conversationId } }
        : {}),
    });
  } else {
    await ctx.db.insert("claims", {
      ...lease,
      conversation_id: input.id,
      kind: input.kind,
      ...(input.kind === "terminal" ? { pane_instance: pane } : {}),
    });
  }
  return { status: "held", token: lease.token, remainingMs: duration };
}

function checkHeldClaim(
  row: Doc<"claims"> | null,
  { resource, holder, token, conversationId }: CallerAuthorizedClaimUse,
  now: number,
  ignoreTaskConversation = false,
): Lease | Refusal {
  if (
    resource.kind === "terminal" &&
    (!isValidPaneInstance(resource.paneInstance) ||
      (row && row.pane_instance !== resource.paneInstance))
  ) {
    return { status: "wrong_pane" };
  }
  if (!row || row.holder === undefined) return { status: "free" };
  if (row.token !== token) return { status: "stale_token" };
  if (row.holder !== holder) return { status: "wrong_holder" };
  if (
    !ignoreTaskConversation &&
    resource.kind === "task" &&
    (conversationId !== undefined || row.task?.conversation_id !== undefined) &&
    row.task?.conversation_id !== conversationId
  ) {
    return { status: "wrong_holder" };
  }
  if (row.lease_until <= now) return { status: "expired" };
  return { status: "held", token, remainingMs: row.lease_until - now };
}

export async function withHeldClaim<T, Ctx extends Pick<MutationCtx, "db">>(
  ctx: Ctx,
  input: CallerAuthorizedClaimUse,
  write: (ctx: Ctx) => T | Promise<T>,
): Promise<(Lease & { value: T }) | Refusal> {
  const row = await findClaim(ctx.db, input.resource);
  const result = checkHeldClaim(row, input, input.now ?? Date.now());
  if (result.status !== "held") return result;
  return { ...result, value: await write(ctx) };
}

export async function renewRow(
  ctx: Pick<MutationCtx, "db">,
  row: Doc<"claims"> | null,
  input: CallerAuthorizedClaimUse,
): Promise<Lease | Refusal> {
  const now = input.now ?? Date.now();
  const result = checkHeldClaim(row, input, now);
  if (!row || result.status !== "held") return result;

  const leaseUntil = Math.max(
    row.lease_until,
    now + LEASE_MS[input.resource.kind],
  );
  await ctx.db.patch(row._id, { lease_until: leaseUntil });
  return { status: "held", token: row.token, remainingMs: leaseUntil - now };
}

export async function renew(
  ctx: Pick<MutationCtx, "db">,
  input: CallerAuthorizedClaimUse,
): Promise<Lease | Refusal> {
  const row = await findClaim(ctx.db, input.resource);
  return await renewRow(ctx, row, input);
}

async function clearHeldClaim(
  ctx: Pick<MutationCtx, "db">,
  input: CallerAuthorizedClaimUse,
  ignoreTaskConversation = false,
): Promise<{ status: "cleared"; token: number } | Refusal> {
  const row = await findClaim(ctx.db, input.resource);
  const result = checkHeldClaim(
    row,
    input,
    input.now ?? Date.now(),
    ignoreTaskConversation,
  );
  if (result.status !== "held") return result;
  if (!row) return { status: "free" };

  await clearClaim(ctx, row);
  return { status: "cleared", token: row.token };
}

export function release(
  ctx: Pick<MutationCtx, "db">,
  input: CallerAuthorizedClaimUse,
) {
  return clearHeldClaim(ctx, input);
}

export function revoke(
  ctx: Pick<MutationCtx, "db">,
  input: CallerAuthorizedRevocation,
) {
  return clearHeldClaim(
    ctx,
    {
      resource: input.resource,
      holder: input.targetHolder,
      token: input.token,
      now: input.now,
    },
    true,
  );
}
