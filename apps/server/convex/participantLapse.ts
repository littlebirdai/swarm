import { internal } from "./_generated/api";
import { internalMutation } from "./functions";
import { lapseIdleRungs } from "./lib/participant-lapse.state";
import { LAPSING_RUNGS } from "./lib/participant-rungs.rules";

export const sweep = internalMutation({
  args: {},
  handler: async (ctx): Promise<void> => {
    const now = Date.now();
    let more = false;
    for (const rung of LAPSING_RUNGS)
      if (await lapseIdleRungs(ctx.db, rung, now)) more = true;
    if (more)
      await ctx.scheduler.runAfter(0, internal.participantLapse.sweep, {});
  },
});
