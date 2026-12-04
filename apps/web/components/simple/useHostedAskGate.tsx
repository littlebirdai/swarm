// Whether a NEW ask to the hosted assistant can run right now, read once for
// every way in (the palette's Ask row, the inbox's first asks and composer,
// the context composer), so none of them creates a conversation that can
// only end in a budget or "trouble thinking" notice. While held, the entry
// keeps the person's words and says why in the same sentence the notice
// would (LANE_COPY.plan.allowanceOut, THINKING_DOWN), with the top-up offer
// where the month ran out.
import { TopUpLink } from "../plan/TopUpLink";
import type { HostedAskHold } from "@codecast/client-hooks/use-hosted-ask-gate";

export {
  useHostedAskGate,
  type HostedAskHold,
} from "@codecast/client-hooks/use-hosted-ask-gate";

/** The held sentence, with extra credit offered when the month ran out, so
 *  the line is never a dead end of weeks. */
export function AskHeldLine({
  hold,
  className,
}: {
  hold: HostedAskHold;
  className?: string;
}) {
  return (
    // Wraps rather than truncates: the reset date and the top-up are what
    // make a held ask not a dead end, so neither may be cut.
    <span
      data-cc-ask-held
      className={`flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-sol-text-muted ${className ?? ""}`}
    >
      <span className="min-w-0">{hold.words}</span>
      {hold.allowance && <TopUpLink />}
    </span>
  );
}
