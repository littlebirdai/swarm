import { describe, expect, test } from "bun:test";
import {
  BROKER_CALL_EVENT_TYPES,
  BROKER_CALL_STATES,
  BROKER_CONNECTION_EVENTS,
  BROKER_CONNECTION_STATES,
  brokerConnectionServes,
  INITIAL_BROKER_CONNECTION_STATE,
  transitionBrokerCall,
  transitionBrokerConnection,
  type BrokerCallEvent,
  type BrokerCallEventType,
  type BrokerCallState,
  type BrokerConnectionEvent,
  type BrokerConnectionState,
} from "../src/mcp-broker-state";

const DIGEST = `sha256:${"a".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"b".repeat(64)}`;

const CONNECTION_TABLE: Record<
  BrokerConnectionState,
  Record<BrokerConnectionEvent, string>
> = {
  unconfigured: {
    configure: "connected",
    activate: "!not_configured",
    suspend: "!not_configured",
    resume: "!not_configured",
    revoke: "revoked",
    token_refresh_failed: "!not_configured",
    token_refreshed: "!not_configured",
  },
  connected: {
    configure: "connected",
    activate: "active",
    suspend: "suspended",
    resume: "!not_suspended",
    revoke: "revoked",
    token_refresh_failed: "suspended",
    token_refreshed: "connected",
  },
  active: {
    configure: "!connection_in_use",
    activate: "!already_active",
    suspend: "suspended",
    resume: "!not_suspended",
    revoke: "revoked",
    token_refresh_failed: "suspended",
    token_refreshed: "active",
  },
  suspended: {
    configure: "suspended",
    activate: "active",
    suspend: "!already_suspended",
    resume: "active",
    revoke: "revoked",
    token_refresh_failed: "suspended",
    token_refreshed: "suspended",
  },
  revoked: {
    configure: "!connection_revoked",
    activate: "!connection_revoked",
    suspend: "!connection_revoked",
    resume: "!connection_revoked",
    revoke: "!connection_revoked",
    token_refresh_failed: "!connection_revoked",
    token_refreshed: "!connection_revoked",
  },
};

const CALL_TABLE: Record<
  BrokerCallState,
  Record<BrokerCallEventType, string>
> = {
  received: {
    check_policy: "policy_checked",
    require_approval: "!invalid_transition",
    allow_read: "!invalid_transition",
    deny_policy: "settled_denied:policy_denied",
    approve: "!not_pending_approval",
    deny: "!invalid_transition",
    expire: "!invalid_transition",
    connection_revoked: "settled_denied:connection_revoked",
    forward_started: "!invalid_transition",
    forward_succeeded: "!invalid_transition",
    forward_failed: "!invalid_transition",
  },
  policy_checked: {
    check_policy: "!invalid_transition",
    require_approval: "pending_approval",
    allow_read: "read_allowed",
    deny_policy: "settled_denied:policy_denied",
    approve: "!not_pending_approval",
    deny: "!invalid_transition",
    expire: "!invalid_transition",
    connection_revoked: "settled_denied:connection_revoked",
    forward_started: "!invalid_transition",
    forward_succeeded: "!invalid_transition",
    forward_failed: "!invalid_transition",
  },
  read_allowed: {
    check_policy: "!invalid_transition",
    require_approval: "!invalid_transition",
    allow_read: "!invalid_transition",
    deny_policy: "settled_denied:policy_denied",
    approve: "!not_pending_approval",
    deny: "!invalid_transition",
    expire: "!invalid_transition",
    connection_revoked: "settled_denied:connection_revoked",
    forward_started: "forwarding",
    forward_succeeded: "!invalid_transition",
    forward_failed: "!invalid_transition",
  },
  pending_approval: {
    check_policy: "!invalid_transition",
    require_approval: "!invalid_transition",
    allow_read: "!invalid_transition",
    deny_policy: "settled_denied:policy_denied",
    approve: "approved",
    deny: "settled_denied:approval_denied",
    expire: "settled_expired:approval_expired",
    connection_revoked: "settled_denied:connection_revoked",
    forward_started: "!invalid_transition",
    forward_succeeded: "!invalid_transition",
    forward_failed: "!invalid_transition",
  },
  approved: {
    check_policy: "!invalid_transition",
    require_approval: "!invalid_transition",
    allow_read: "!invalid_transition",
    deny_policy: "settled_denied:policy_denied",
    approve: "!not_pending_approval",
    deny: "!invalid_transition",
    expire: "settled_expired:approval_expired",
    connection_revoked: "settled_denied:connection_revoked",
    forward_started: "forwarding",
    forward_succeeded: "!invalid_transition",
    forward_failed: "!invalid_transition",
  },
  forwarding: {
    check_policy: "!invalid_transition",
    require_approval: "!invalid_transition",
    allow_read: "!invalid_transition",
    deny_policy: "!invalid_transition",
    approve: "!not_pending_approval",
    deny: "!invalid_transition",
    expire: "!invalid_transition",
    connection_revoked: "!invalid_transition",
    forward_started: "!invalid_transition",
    forward_succeeded: "settled_ok",
    forward_failed: "settled_error:upstream_error",
  },
  settled_ok: allRefused("already_settled"),
  settled_denied: allRefused("already_settled"),
  settled_error: allRefused("already_settled"),
  settled_expired: allRefused("already_settled"),
};

function allRefused(reason: string): Record<BrokerCallEventType, string> {
  return Object.fromEntries(
    BROKER_CALL_EVENT_TYPES.map((event) => [event, `!${reason}`]),
  ) as Record<BrokerCallEventType, string>;
}

function eventOf(type: BrokerCallEventType): BrokerCallEvent {
  return type === "approve"
    ? { type, presentedDigest: DIGEST, boundDigest: DIGEST }
    : { type };
}

function describeConnection(
  state: BrokerConnectionState,
  event: BrokerConnectionEvent,
) {
  const next = transitionBrokerConnection(state, event);
  return next.ok ? next.state : `!${next.reason}`;
}

function describeCall(state: BrokerCallState, event: BrokerCallEvent) {
  const next = transitionBrokerCall(state, event);
  if (!next.ok) return `!${next.reason}`;
  return next.settledReason
    ? `${next.state}:${next.settledReason}`
    : next.state;
}

describe("broker connection lifecycle", () => {
  const cells = BROKER_CONNECTION_STATES.flatMap((state) =>
    BROKER_CONNECTION_EVENTS.map((event) => [state, event] as const),
  );

  test("the table covers 35 cells", () => {
    expect(cells.length).toBe(35);
    expect(
      Object.values(CONNECTION_TABLE).flatMap((row) => Object.keys(row)).length,
    ).toBe(35);
  });

  test.each(cells)("%s + %s", (state, event) => {
    expect(describeConnection(state, event)).toBe(
      CONNECTION_TABLE[state][event],
    );
  });

  test("a new connector starts unconfigured and serves only when active", () => {
    expect(INITIAL_BROKER_CONNECTION_STATE).toBe("unconfigured");
    expect(
      BROKER_CONNECTION_STATES.filter((state) => brokerConnectionServes(state)),
    ).toEqual(["active"]);
  });
});

describe("broker call mediation", () => {
  const cells = BROKER_CALL_STATES.flatMap((state) =>
    BROKER_CALL_EVENT_TYPES.map((event) => [state, event] as const),
  );

  test("the table covers 110 cells", () => {
    expect(cells.length).toBe(110);
    expect(
      Object.values(CALL_TABLE).flatMap((row) => Object.keys(row)).length,
    ).toBe(110);
  });

  test.each(cells)("%s + %s", (state, event) => {
    expect(describeCall(state, eventOf(event))).toBe(CALL_TABLE[state][event]);
  });

  test("approve refuses a mismatched or malformed digest", () => {
    expect(
      describeCall("pending_approval", {
        type: "approve",
        presentedDigest: OTHER_DIGEST,
        boundDigest: DIGEST,
      }),
    ).toBe("!digest_mismatch");
    expect(
      describeCall("pending_approval", {
        type: "approve",
        presentedDigest: "sha256:abc",
        boundDigest: "sha256:abc",
      }),
    ).toBe("!digest_mismatch");
    expect(
      describeCall("pending_approval", {
        type: "approve",
        presentedDigest: "",
        boundDigest: "",
      }),
    ).toBe("!digest_mismatch");
  });

  test("no path reaches forwarding from pending approval without approve", () => {
    const reachable = new Set<BrokerCallState>(["pending_approval"]);
    const queue: BrokerCallState[] = ["pending_approval"];
    while (queue.length) {
      const state = queue.shift()!;
      for (const type of BROKER_CALL_EVENT_TYPES) {
        if (type === "approve") continue;
        const next = transitionBrokerCall(state, eventOf(type));
        if (next.ok && !reachable.has(next.state)) {
          reachable.add(next.state);
          queue.push(next.state);
        }
      }
    }
    expect(reachable.has("approved")).toBe(false);
    expect(reachable.has("forwarding")).toBe(false);
    expect(reachable.has("settled_ok")).toBe(false);
  });
});
