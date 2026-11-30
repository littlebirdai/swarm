import { useState } from "react";
import {
  answerAccessRequest,
  openAccessRequest,
  useParticipantRequest,
} from "../../hooks/use-participants";
import type { ParticipantRequest } from "../../store/steer-composer-state";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { grantLedger, RUNG_NAME } from "../../lib/access-request-ledger";

export function ParticipantRequestActions({
  conversationId,
  participantId,
  requestedAt,
  notificationId,
}: {
  conversationId: string;
  participantId: string;
  requestedAt: number | undefined;
  notificationId: string;
}) {
  const { request } = useParticipantRequest(conversationId, participantId);
  const [review, setReview] = useState<ParticipantRequest | null>(null);
  const open = openAccessRequest(request, requestedAt);
  if (!open && !review) return null;

  const current =
    review &&
    open &&
    open.requested_at === review.requested_at &&
    open.requested_rung === review.requested_rung &&
    open.rung === review.rung
      ? open
      : null;
  const answer = (row: ParticipantRequest, kind: "grant" | "refuse") =>
    void answerAccessRequest(row, kind, notificationId)?.catch(() => {});
  const confirm = () => {
    if (!current) return;
    setReview(null);
    answer(current, "grant");
  };

  return (
    <div
      role="group"
      aria-label="Answer the request"
      className="flex items-center gap-2 px-5 pb-3 pl-[68px]"
    >
      {open && (
        <>
          <button
            type="button"
            aria-haspopup="dialog"
            onClick={() => setReview(open)}
            className="h-7 px-3 rounded-full text-xs font-medium border border-sol-green/50 bg-sol-green/20 text-sol-green hover:bg-sol-green/30 transition-colors"
          >
            Grant {RUNG_NAME[open.requested_rung!]}
          </button>
          <button
            type="button"
            onClick={() => answer(open, "refuse")}
            className="h-7 px-3 rounded-full text-xs font-medium border border-sol-border text-sol-text-muted hover:bg-sol-bg-alt transition-colors"
          >
            Refuse
          </button>
        </>
      )}
      {review && (
        <SwitchReview
          ledger={{
            ...grantLedger(review),
            blocked: current ? undefined : "The request changed",
          }}
          onClose={() => setReview(null)}
          onConfirm={confirm}
        />
      )}
    </div>
  );
}
