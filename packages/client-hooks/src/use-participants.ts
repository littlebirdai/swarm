import { useCallback } from "react";
import { useShallow } from "zustand/react/shallow";
import { api } from "@codecast/convex/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";
import { useInboxStore } from "@codecast/client-store/inbox-store";
import type {
  ParticipantAccess,
  ParticipantRequest,
} from "@codecast/client-store/steer-composer-state";
import { entityIdArgs, useSyncCollection } from "./use-sync-collection";

export type SendLevel =
  | "owner"
  | "team"
  | "granted"
  | "requested"
  | "denied"
  | "shared"
  | "owner_only"
  | "anonymous";

const RANK = ["view", "suggest", "drive", "type", "owner"];
export const drives = (rung: string | null | undefined) =>
  !!rung && RANK.indexOf(rung) >= RANK.indexOf("drive");

export function sendLevelOf(
  access: ParticipantAccess | undefined,
): SendLevel | undefined {
  if (!access) return undefined;
  if (!access.rung || !access.access) return "denied";
  if (access.rung === "owner") return "owner";
  if (drives(access.rung)) return access.access === "team" ? "team" : "granted";
  if (!access.can_request_drive) return "owner_only";
  if (drives(access.requested_rung)) return "requested";
  return access.set_by_owner ? "denied" : "shared";
}

export function useParticipantAccess(conversationId: string | undefined) {
  const select = useCallback(
    (access: FunctionReturnType<typeof api.participants.mine> | undefined) =>
      access && conversationId
        ? [{ ...access, _id: conversationId }]
        : undefined,
    [conversationId],
  );
  useSyncCollection(
    "participantAccess",
    api.participants.mine,
    entityIdArgs("conversation_id", conversationId),
    { select },
  );
  return useInboxStore((state) =>
    conversationId
      ? sendLevelOf(state.participantAccess[conversationId])
      : undefined,
  );
}

export function useParticipantRequests(conversationId: string) {
  return useRequestFeed(conversationId).rows;
}

function useRequestFeed(conversationId: string) {
  const select = useCallback(
    (rows: FunctionReturnType<typeof api.participants.requests> | undefined) =>
      rows?.map((row) => ({
        ...row,
        _id: row.participant_id,
        conversation_id: conversationId,
      })),
    [conversationId],
  );
  const dropAbsent = useCallback(
    (row: { conversation_id: string }) =>
      row.conversation_id === conversationId,
    [conversationId],
  );
  const { ready } = useSyncCollection(
    "participantRequests",
    api.participants.requests,
    entityIdArgs("conversation_id", conversationId),
    { select, dropAbsent },
  );
  const rows = useInboxStore(
    useShallow((state) =>
      Object.values(state.participantRequests)
        .filter((row) => row.conversation_id === conversationId)
        .sort((a, b) => b.updated_at - a.updated_at),
    ),
  );
  return { rows, ready };
}

export function useParticipantRequest(
  conversationId: string,
  participantId: string,
) {
  const { rows, ready } = useRequestFeed(conversationId);
  return { request: rows.find((row) => row._id === participantId), ready };
}

export type AccessRequestState =
  | { kind: "open"; request: ParticipantRequest }
  | { kind: "loading" }
  | { kind: "none"; request: ParticipantRequest | undefined };

export function accessRequestState(
  request: ParticipantRequest | undefined,
  ready: boolean,
  requestedAt: number | undefined,
): AccessRequestState {
  const open = openAccessRequest(request, requestedAt);
  if (open) return { kind: "open", request: open };
  if (!ready && !request) return { kind: "loading" };
  return { kind: "none", request };
}

export function openAccessRequest(
  request: ParticipantRequest | undefined,
  requestedAt: number | undefined,
) {
  return request?.requested_rung &&
    request.requested_at !== null &&
    request.requested_at === requestedAt
    ? request
    : null;
}

export function answerAccessRequest(
  row: ParticipantRequest,
  answer: "grant" | "refuse",
  notificationId?: string,
) {
  if (!row.requested_rung || row.requested_at === null) return;
  const store = useInboxStore.getState();
  const target = {
    conversationId: row.conversation_id,
    participantId: row._id,
    userId: String(row.user_id),
  };
  const requestedAt = row.requested_at;
  return store
    .changeParticipant(
      answer === "grant"
        ? { kind: "grant", ...target, rung: row.requested_rung, requestedAt }
        : { kind: "refuse", ...target, requestedAt },
    )
    .then(() => {
      if (notificationId)
        useInboxStore.getState().markNotificationRead(notificationId);
    });
}
