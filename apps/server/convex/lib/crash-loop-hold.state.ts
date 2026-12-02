import {
  recordQuickFailure,
  startGate,
  startHoldText,
  type StartHold,
} from "@codecast/sessions/crash-loop-hold";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { writeStartHold } from "./sessionStatusWriter";

export interface StartFailureRecord {
  held: boolean;
  hold: StartHold | undefined;
  conversation: any | null;
}

export async function recordStartFailure(
  ctx: Pick<MutationCtx, "db">,
  conversationId: Id<"conversations">,
  at: number,
  reason: string,
): Promise<StartFailureRecord> {
  const conversation: any = await ctx.db.get(conversationId);
  if (!conversation) return { held: false, hold: undefined, conversation };
  const prior: StartHold | undefined = conversation.start_hold;
  const { hold, held } = recordQuickFailure(prior, at, reason.slice(0, 300));
  if (hold === prior) return { held: false, hold, conversation };
  const gate = startGate(hold, at);
  const written = await writeStartHold(
    ctx,
    conversation,
    hold,
    held && !gate.admit ? { text: startHoldText(gate), at } : undefined,
  );
  return {
    held,
    hold: written,
    conversation: { ...conversation, start_hold: written },
  };
}

export function startHoldRefusal(conversation: any, now: number) {
  const gate = startGate(conversation?.start_hold, now);
  if (gate.admit) return null;
  return {
    state: "busy" as const,
    reason: "crash_loop_hold",
    ...(gate.until !== null ? { retry_after_ms: gate.until - now } : {}),
    failure: {
      code: "CRASH_LOOP_HOLD",
      message: startHoldText(gate),
      retryable: false,
    },
  };
}
