import { getAuthSessionId, getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError, v } from "convex/values";
import {
  terminalViewerPublish,
  type RelayGrantClaims,
} from "@codecast/relay-contract";
import {
  PANE_COMMAND_DEBOUNCE_MS,
  isValidPaneTarget,
} from "@codecast/daemon/terminalStream";
import type { Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { requireUser } from "./lib/auth";
import { terminalPublisher } from "./lib/terminalPublisher";
import { terminalPaneHub } from "./lib/terminal-pane-hub.rules";
import { paneArgs, terminalPaneAccess } from "./lib/terminal-pane-access.rules";
import { checkRateLimit, RateLimitError } from "./rateLimit";
import {
  machineRelayGrantConfig,
  RELAY_GRANT_REQUESTS_PER_MINUTE,
  RELAY_GRANT_TTL_MS,
  relayId,
  signRelayGrant,
} from "./relayGrants";

const WAKE_PRUNE_AFTER_MS = 24 * 60 * 60 * 1000;
const WAKE_PRUNE_LIMIT = 500;
const WAKES_PER_MINUTE = 30;
const omittedHub = v.object({
  id: v.string(),
  reason: v.literal("inaccessible"),
});

export const wakePane = mutation({
  args: paneArgs,
  handler: async (ctx, args) => {
    const viewer = await requireUser(ctx);
    const access = await terminalPaneAccess(ctx, viewer, args);
    if (!access)
      return { ok: false as const, reason: "unknown-device" as const };
    const now = Date.now();
    const wake = await ctx.db
      .query("terminal_pane_wakes")
      .withIndex("by_user_device_target", (q) =>
        q
          .eq("user_id", access.queueUser)
          .eq("device_id", args.device_id)
          .eq("target", args.target),
      )
      .first();
    if (wake && now - wake.requested_at < PANE_COMMAND_DEBOUNCE_MS)
      return { ok: true as const, dispatched: false, hub: access.hub };
    try {
      await checkRateLimit(
        ctx,
        viewer,
        "terminalStream.wake",
        WAKES_PER_MINUTE,
      );
    } catch (error) {
      if (error instanceof RateLimitError)
        return { ok: false as const, reason: "rate-limited" as const };
      throw error;
    }
    await ctx.db.insert("daemon_commands", {
      user_id: access.queueUser,
      command: "stream_pane" as const,
      args: JSON.stringify({ target: args.target, hub: access.hub }),
      created_at: now,
      target_device_id: args.device_id,
    });
    if (wake) await ctx.db.patch(wake._id, { requested_at: now });
    else
      await ctx.db.insert("terminal_pane_wakes", {
        user_id: access.queueUser,
        device_id: args.device_id,
        target: args.target,
        requested_at: now,
      });
    return { ok: true as const, dispatched: true, hub: access.hub };
  },
});

export const pruneStaleWakes = internalMutation({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db
      .query("terminal_pane_wakes")
      .withIndex("by_requested_at", (q) =>
        q.lt("requested_at", Date.now() - WAKE_PRUNE_AFTER_MS),
      )
      .take(WAKE_PRUNE_LIMIT);
    for (const row of rows) await ctx.db.delete(row._id);
    return { deleted: rows.length };
  },
});

const terminalGrantResult = v.union(
  v.object({
    status: v.literal("ok"),
    url: v.string(),
    token: v.string(),
    ttl_ms: v.number(),
    hub: v.string(),
    publish: v.array(v.string()),
    omitted: v.array(omittedHub),
  }),
  v.object({ status: v.literal("denied"), omitted: v.array(omittedHub) }),
  v.object({ status: v.literal("unauthenticated") }),
  v.object({ status: v.literal("unavailable") }),
  v.object({ status: v.literal("rate_limited") }),
);

async function userGrantDeadline(ctx: MutationCtx, userId: Id<"users">) {
  const identity = await ctx.auth.getUserIdentity();
  const rawSessionId = await getAuthSessionId(ctx);
  const sessionId = rawSessionId
    ? ctx.db.normalizeId("authSessions", rawSessionId)
    : null;
  const session = sessionId ? await ctx.db.get(sessionId) : null;
  const jwtDeadlineMs =
    typeof identity?.exp === "number" ? identity.exp * 1000 : undefined;
  if (
    (sessionId && session?.userId !== userId) ||
    (session && !Number.isFinite(session.expirationTime)) ||
    (jwtDeadlineMs !== undefined && !Number.isFinite(jwtDeadlineMs))
  )
    return null;
  return Math.min(
    session?.expirationTime ?? Infinity,
    jwtDeadlineMs ?? Infinity,
  );
}

async function signTerminalGrant(
  ctx: MutationCtx,
  config: NonNullable<ReturnType<typeof machineRelayGrantConfig>>,
  rateUser: Id<"users">,
  rateKey: string,
  subject: RelayGrantClaims["subject"],
  hub: string,
  publish: RelayGrantClaims["grants"][number]["publish"],
  deadline: number,
) {
  const now = Date.now();
  const expires = Math.floor(Math.min(now + RELAY_GRANT_TTL_MS, deadline));
  if (expires <= now) return { status: "unauthenticated" } as const;
  try {
    const issuance = await checkRateLimit(
      ctx,
      rateUser,
      rateKey,
      RELAY_GRANT_REQUESTS_PER_MINUTE,
      1,
      expires,
      now,
    );
    if (!issuance) return { status: "unavailable" } as const;
    const token = await signRelayGrant(config, {
      subject,
      issued_at_ms: issuance.issuedAtMs,
      grant_seq: issuance.sequence,
      expires_at_ms: expires,
      grants: [
        {
          kind: "terminal",
          id: hub,
          publish,
        } as RelayGrantClaims["grants"][number],
      ],
    });
    return {
      status: "ok" as const,
      url: config.url,
      token,
      ttl_ms: expires - issuance.issuedAtMs,
      hub,
      publish: Array.from(publish, String),
      omitted: [] as { id: string; reason: "inaccessible" }[],
    };
  } catch (error) {
    if (error instanceof RateLimitError)
      return { status: "rate_limited" } as const;
    throw new ConvexError("unavailable");
  }
}

export const mintTerminalViewer = mutation({
  args: paneArgs,
  returns: terminalGrantResult,
  handler: async (ctx, args) => {
    const config = machineRelayGrantConfig();
    if (!config) return { status: "unavailable" } as const;
    const userId = await getAuthUserId(ctx);
    if (!userId || !(await ctx.db.get(userId)))
      return { status: "unauthenticated" } as const;
    const deadline = await userGrantDeadline(ctx, userId);
    if (deadline === null) return { status: "unauthenticated" } as const;
    const access = await terminalPaneAccess(ctx, userId, args);
    if (!access)
      return {
        status: "denied" as const,
        omitted: [{ id: args.target, reason: "inaccessible" as const }],
      };
    return signTerminalGrant(
      ctx,
      config,
      userId,
      "terminalStream.grant",
      { kind: "user", id: userId },
      access.hub,
      terminalViewerPublish(access.rung),
      deadline,
    );
  },
});

export const mintTerminalMachine = mutation({
  args: { api_token: v.string(), device_id: v.string(), target: v.string() },
  returns: terminalGrantResult,
  handler: async (ctx, args) => {
    const config = machineRelayGrantConfig();
    if (!config) return { status: "unavailable" } as const;
    const owner = await terminalPublisher(
      ctx,
      args.api_token,
      args.device_id,
      true,
    );
    if (!owner) return { status: "unauthenticated" } as const;
    const device = await ctx.db
      .query("devices")
      .withIndex("by_user_device", (q) =>
        q.eq("user_id", owner).eq("device_id", args.device_id),
      )
      .first();
    if (
      !device ||
      !relayId.test(args.device_id) ||
      !isValidPaneTarget(args.target)
    )
      return {
        status: "denied" as const,
        omitted: [{ id: args.target, reason: "inaccessible" as const }],
      };
    return signTerminalGrant(
      ctx,
      config,
      owner,
      `terminalStream.grant:${device._id}`,
      { kind: "machine", id: device._id },
      await terminalPaneHub(owner, args.device_id, args.target),
      ["terminal_frame", "terminal_clipboard"],
      Infinity,
    );
  },
});
