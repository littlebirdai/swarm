export const BROKER_CONNECTION_STATES = [
  "unconfigured",
  "connected",
  "active",
  "suspended",
  "revoked",
] as const;
export type BrokerConnectionState = (typeof BROKER_CONNECTION_STATES)[number];

export const BROKER_CONNECTION_EVENTS = [
  "configure",
  "activate",
  "suspend",
  "resume",
  "revoke",
  "token_refresh_failed",
  "token_refreshed",
] as const;
export type BrokerConnectionEvent = (typeof BROKER_CONNECTION_EVENTS)[number];

export const INITIAL_BROKER_CONNECTION_STATE: BrokerConnectionState =
  "unconfigured";

export type BrokerConnectionRefusal =
  | "not_configured"
  | "connection_in_use"
  | "already_active"
  | "already_suspended"
  | "not_suspended"
  | "connection_revoked";

export type BrokerConnectionTransition =
  | { ok: true; state: BrokerConnectionState; changed: boolean }
  | {
      ok: false;
      state: BrokerConnectionState;
      reason: BrokerConnectionRefusal;
    };

function moveConnection(
  from: BrokerConnectionState,
  to: BrokerConnectionState,
): BrokerConnectionTransition {
  return { ok: true, state: to, changed: from !== to };
}

function refuseConnection(
  state: BrokerConnectionState,
  reason: BrokerConnectionRefusal,
): BrokerConnectionTransition {
  return { ok: false, state, reason };
}

export function transitionBrokerConnection(
  state: BrokerConnectionState,
  event: BrokerConnectionEvent,
): BrokerConnectionTransition {
  if (state === "revoked") return refuseConnection(state, "connection_revoked");
  if (event === "revoke") return moveConnection(state, "revoked");
  switch (state) {
    case "unconfigured":
      return event === "configure"
        ? moveConnection(state, "connected")
        : refuseConnection(state, "not_configured");
    case "connected":
      switch (event) {
        case "configure":
        case "token_refreshed":
          return moveConnection(state, "connected");
        case "activate":
          return moveConnection(state, "active");
        case "suspend":
        case "token_refresh_failed":
          return moveConnection(state, "suspended");
        case "resume":
          return refuseConnection(state, "not_suspended");
      }
      break;
    case "active":
      switch (event) {
        case "configure":
          return refuseConnection(state, "connection_in_use");
        case "activate":
          return refuseConnection(state, "already_active");
        case "suspend":
        case "token_refresh_failed":
          return moveConnection(state, "suspended");
        case "resume":
          return refuseConnection(state, "not_suspended");
        case "token_refreshed":
          return moveConnection(state, "active");
      }
      break;
    case "suspended":
      switch (event) {
        case "configure":
          return moveConnection(state, "suspended");
        case "activate":
        case "resume":
          return moveConnection(state, "active");
        case "suspend":
          return refuseConnection(state, "already_suspended");
        case "token_refresh_failed":
        case "token_refreshed":
          return moveConnection(state, "suspended");
      }
      break;
  }
  return refuseConnection(state, "connection_revoked");
}

export function brokerConnectionServes(state: BrokerConnectionState): boolean {
  return state === "active";
}

export const BROKER_CALL_STATES = [
  "received",
  "policy_checked",
  "read_allowed",
  "pending_approval",
  "approved",
  "forwarding",
  "settled_ok",
  "settled_denied",
  "settled_error",
  "settled_expired",
] as const;
export type BrokerCallState = (typeof BROKER_CALL_STATES)[number];

export const BROKER_CALL_EVENT_TYPES = [
  "check_policy",
  "require_approval",
  "allow_read",
  "deny_policy",
  "approve",
  "deny",
  "expire",
  "connection_revoked",
  "forward_started",
  "forward_succeeded",
  "forward_failed",
] as const;
export type BrokerCallEventType = (typeof BROKER_CALL_EVENT_TYPES)[number];

export type BrokerCallEvent =
  | {
      type: "approve";
      presentedDigest: string;
      boundDigest: string;
    }
  | { type: Exclude<BrokerCallEventType, "approve"> };

export type BrokerSettledReason =
  | "policy_denied"
  | "approval_denied"
  | "connection_revoked"
  | "approval_expired"
  | "upstream_error";

export type BrokerCallRefusal =
  | "already_settled"
  | "invalid_transition"
  | "digest_mismatch"
  | "not_pending_approval";

export type BrokerCallTransition =
  | {
      ok: true;
      state: BrokerCallState;
      settledReason?: BrokerSettledReason;
    }
  | { ok: false; state: BrokerCallState; reason: BrokerCallRefusal };

export function isBrokerCallSettled(state: BrokerCallState): boolean {
  return state.startsWith("settled_");
}

function moveCall(
  state: BrokerCallState,
  settledReason?: BrokerSettledReason,
): BrokerCallTransition {
  return settledReason
    ? { ok: true, state, settledReason }
    : { ok: true, state };
}

function refuseCall(
  state: BrokerCallState,
  reason: BrokerCallRefusal,
): BrokerCallTransition {
  return { ok: false, state, reason };
}

const PRE_FORWARD_STATES: ReadonlySet<BrokerCallState> = new Set([
  "received",
  "policy_checked",
  "read_allowed",
  "pending_approval",
  "approved",
]);

export function transitionBrokerCall(
  state: BrokerCallState,
  event: BrokerCallEvent,
): BrokerCallTransition {
  if (isBrokerCallSettled(state)) return refuseCall(state, "already_settled");
  if (event.type === "approve") {
    if (state !== "pending_approval")
      return refuseCall(state, "not_pending_approval");
    if (
      !BROKER_CALL_DIGEST_PATTERN.test(event.boundDigest) ||
      event.presentedDigest !== event.boundDigest
    )
      return refuseCall(state, "digest_mismatch");
    return moveCall("approved");
  }
  if (event.type === "connection_revoked" || event.type === "deny_policy") {
    if (!PRE_FORWARD_STATES.has(state))
      return refuseCall(state, "invalid_transition");
    return moveCall(
      "settled_denied",
      event.type === "connection_revoked"
        ? "connection_revoked"
        : "policy_denied",
    );
  }
  switch (state) {
    case "received":
      return event.type === "check_policy"
        ? moveCall("policy_checked")
        : refuseCall(state, "invalid_transition");
    case "policy_checked":
      if (event.type === "require_approval")
        return moveCall("pending_approval");
      if (event.type === "allow_read") return moveCall("read_allowed");
      return refuseCall(state, "invalid_transition");
    case "read_allowed":
      return event.type === "forward_started"
        ? moveCall("forwarding")
        : refuseCall(state, "invalid_transition");
    case "pending_approval":
      if (event.type === "deny")
        return moveCall("settled_denied", "approval_denied");
      if (event.type === "expire")
        return moveCall("settled_expired", "approval_expired");
      return refuseCall(state, "invalid_transition");
    case "approved":
      if (event.type === "forward_started") return moveCall("forwarding");
      if (event.type === "expire")
        return moveCall("settled_expired", "approval_expired");
      return refuseCall(state, "invalid_transition");
    case "forwarding":
      if (event.type === "forward_succeeded") return moveCall("settled_ok");
      if (event.type === "forward_failed")
        return moveCall("settled_error", "upstream_error");
      return refuseCall(state, "invalid_transition");
  }
  return refuseCall(state, "already_settled");
}

export const BROKER_CALL_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;
