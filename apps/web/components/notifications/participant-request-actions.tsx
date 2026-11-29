import { useState } from "react";
import { toast } from "sonner";
import { useParticipantRequests } from "../../hooks/use-participants";
import { serverErrorText } from "../../lib/errorCause";
import { useInboxStore } from "../../store/inboxStore";
import type { ParticipantRequest } from "../../store/steer-composer-state";
import {
  SwitchReview,
  type SwitchLedger,
} from "../consequential/ConsequentialSwitch";

type Rung = NonNullable<ParticipantRequest["requested_rung"]> | "owner";
type Answer = "grant" | "refuse";

const RUNG_NAME: Record<Rung, string> = {
  view: "View",
  suggest: "Suggest",
  drive: "Drive",
  type: "Type",
  owner: "Owner",
};

const RUNG_POWER: Record<Rung, string> = {
  view: "Read the session",
  suggest: "Propose messages",
  drive: "Send and steer",
  type: "Type in the terminal",
  owner: "Everything",
};

export function answerLedger(
  answer: Answer,
  request: Pick<ParticipantRequest, "name" | "rung" | "requested_rung">,
): SwitchLedger {
  const asked = request.requested_rung ?? "drive";
  const now = request.rung ?? "view";
  if (answer === "grant")
    return {
      name: `Grant ${RUNG_NAME[asked]}`,
      subject: request.name,
      shift: [RUNG_NAME[now], RUNG_NAME[asked]],
      figures: [],
      rows: [
        { k: "Person", v: request.name },
        { k: "Can", v: RUNG_POWER[asked], tone: "warn" },
      ],
      stop: "Lower the rung",
      confirm: `Grant ${RUNG_NAME[asked]}`,
      keep: "Cancel",
    };
  return {
    name: "Refuse",
    subject: request.name,
    shift: null,
    figures: [],
    rows: [
      { k: "Asked for", v: RUNG_NAME[asked] },
      { k: "Stays at", v: RUNG_NAME[now] },
    ],
    confirm: "Refuse",
    keep: "Cancel",
  };
}

export function ParticipantRequestActions({
  conversationId,
  participantId,
  notificationId,
}: {
  conversationId: string;
  participantId: string;
  notificationId: string;
}) {
  const requests = useParticipantRequests(conversationId);
  const request = requests.find((row) => row._id === participantId);
  const [review, setReview] = useState<{
    answer: Answer;
    request: ParticipantRequest;
  } | null>(null);
  const open = request?.requested_rung ? request : null;
  if (!open && !review) return null;

  const current =
    review && open?.requested_at === review.request.requested_at ? open : null;
  const press = (answer: Answer) =>
    open && setReview({ answer, request: open });
  const confirm = () => {
    if (!review || !current?.requested_rung || current.requested_at === null)
      return;
    setReview(null);
    const store = useInboxStore.getState();
    const target = {
      conversationId,
      participantId: current._id,
      userId: String(current.user_id),
    };
    void store
      .changeParticipant(
        review.answer === "grant"
          ? { kind: "grant", ...target, rung: current.requested_rung }
          : { kind: "refuse", ...target, requestedAt: current.requested_at },
      )
      .catch((error) => toast.error(serverErrorText(error)));
    store.markNotificationRead(notificationId);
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
            onClick={() => press("grant")}
            className="h-7 px-3 rounded-full text-xs font-medium border border-sol-green/50 bg-sol-green/20 text-sol-green hover:bg-sol-green/30 transition-colors"
          >
            Grant {RUNG_NAME[open.requested_rung!]}
          </button>
          <button
            type="button"
            aria-haspopup="dialog"
            onClick={() => press("refuse")}
            className="h-7 px-3 rounded-full text-xs font-medium border border-sol-border text-sol-text-muted hover:bg-sol-bg-alt transition-colors"
          >
            Refuse
          </button>
        </>
      )}
      {review && (
        <SwitchReview
          ledger={{
            ...answerLedger(review.answer, review.request),
            blocked: current ? undefined : "The request changed",
          }}
          onClose={() => setReview(null)}
          onConfirm={confirm}
        />
      )}
    </div>
  );
}
