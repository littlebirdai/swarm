import { internalMutation, mutation } from "./functions";
import { requireUser } from "./lib/auth";
import { paneArgs, terminalPaneAccess } from "./lib/terminal-pane-access.rules";
import { PANE_COMMAND_DEBOUNCE_MS } from "@codecast/daemon/terminalStream";

const WAKE_PRUNE_AFTER_MS = 24 * 60 * 60 * 1000;
const WAKE_PRUNE_LIMIT = 500;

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
