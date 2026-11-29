import { useState } from "react";
import { useParticipantRequests } from "../../hooks/use-participants";
import { useInboxStore } from "../../store/inboxStore";
import type { ParticipantRequest } from "../../store/steer-composer-state";
import {
  SwitchReview,
  type SwitchLedger,
} from "../consequential/ConsequentialSwitch";

type Rung = NonNullable<ParticipantRequest["requested_rung"]> | "owner";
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

export function grantLedger(
  request: Pick<ParticipantRequest, "name" | "rung" | "requested_rung">,
): SwitchLedger {
  const asked = request.requested_rung ?? "drive";
  return {
    name: `Grant ${RUNG_NAME[asked]}`,
    subject: request.name,
    shift: request.rung ? [RUNG_NAME[request.rung], RUNG_NAME[asked]] : null,
    figures: [],
    rows: [
      { k: "Person", v: request.name },
      { k: "Can", v: RUNG_POWER[asked], tone: "warn" },
    ],
    stop: "Lower the rung",
    confirm: `Grant ${RUNG_NAME[asked]}`,
    keep: "Cancel",
  };
}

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
  const requests = useParticipantRequests(conversationId);
  const request = requests.find((row) => row._id === participantId);
  const [review, setReview] = useState<ParticipantRequest | null>(null);
  const open =
    request?.requested_rung &&
    request.requested_at !== null &&
    request.requested_at === requestedAt
      ? request
      : null;
  if (!open && !review) return null;

  const current =
    review &&
    open &&
    open.requested_at === review.requested_at &&
    open.requested_rung === review.requested_rung &&
    open.rung === review.rung
      ? open
      : null;
  const answer = (row: ParticipantRequest, kind: "grant" | "refuse") => {
    if (!row.requested_rung || row.requested_at === null) return;
    const store = useInboxStore.getState();
    const target = {
      conversationId,
      participantId: row._id,
      userId: String(row.user_id),
    };
    const requestedAt = row.requested_at;
    void store
      .changeParticipant(
        kind === "grant"
          ? { kind: "grant", ...target, rung: row.requested_rung, requestedAt }
          : { kind: "refuse", ...target, requestedAt },
      )
      .then(
        () => useInboxStore.getState().markNotificationRead(notificationId),
        () => {},
      );
  };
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
