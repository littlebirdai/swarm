import { afterEach, expect, test } from "bun:test";
import type { ReadyBinding } from "@codecast/agent-clients/executionBinding";
import type { ClaimGrant } from "@codecast/edge-client";
import { RELAY_SESSION_LIVENESS_CAPABILITY } from "@codecast/edge-contract";
import { pollUntil } from "../test-helpers/pollUntil.js";
import {
  checkpointOf,
  codexOwnedProfile,
  startOwnedRelayContact,
} from "./codex-pilot-settings.js";

const claim: ClaimGrant = {
  v: 1,
  status: "granted",
  session: "conv-1",
  run: 7,
  fencing_token: "fence-7",
  lease_ms: 60_000,
  last_pane_instance: 0,
};

const binding: ReadyBinding = {
  conversationId: "conv-1",
  epoch: 1,
  requestedAgent: "codex",
  actualAgent: "codex",
  transport: "app-server",
  runtimeId: "thread-1",
  handle:
    'owned-codex:{"threadId":"thread-1","sandbox":"read-only","policyLevel":"agent_decides"}',
  ownerDeviceId: "machine-1",
  daemonBootId: "boot-1",
  operationId: "op-1",
  appliedConfigurationRevision: 1,
  protocolVersion: 1,
  capabilities: [],
};

const welcome = {
  status: "ok",
  version: 1,
  policy: {
    revision: 1,
    heartbeat_interval_ms: 1_000,
    uplink_interval_ms: 250,
    limits: {
      max_batch_events: 100,
      max_batch_bytes: 1000,
      max_blob_bytes: 1000,
    },
    capabilities: [RELAY_SESSION_LIVENESS_CAPABILITY],
  },
};

const grant = {
  v: 1,
  status: "ok",
  url: "wss://relay.test/relay",
  token: "relay-token",
  ttl_ms: 30_000,
};

type Frame = { type: string; [key: string]: unknown };

function fakeWebSocket(frames: Frame[], dialed: string[]) {
  return class {
    private readonly events = new EventTarget();
    constructor(url: string) {
      dialed.push(url);
      queueMicrotask(() => this.events.dispatchEvent(new Event("open")));
    }
    addEventListener(type: string, listener: (event: Event) => void) {
      this.events.addEventListener(type, listener);
    }
    close() {}
    send(wire: string) {
      const frame = JSON.parse(wire) as Frame;
      frames.push(frame);
      if (frame.type === "connect")
        this.reply({
          type: "hello",
          status: "ok",
          version: 1,
          capabilities: ["session_liveness"],
          connection_id: "machine-connection",
          ttl_ms: grant.ttl_ms,
        });
      if (frame.type === "subscribe")
        this.reply({
          v: 1,
          type: "subscription",
          status: "subscribed",
          hub: frame.hub,
        });
    }
    private reply(frame: object) {
      queueMicrotask(() =>
        this.events.dispatchEvent(
          new MessageEvent("message", { data: JSON.stringify(frame) }),
        ),
      );
    }
  };
}

const realFetch = globalThis.fetch;
const realWebSocket = globalThis.WebSocket;

afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.WebSocket = realWebSocket;
});

test("an owned Codex run publishes relay session liveness with no setting", async () => {
  const operations: string[] = [];
  const frames: Frame[] = [];
  const dialed: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const operation = new URL(String(input)).pathname.split("/").at(-1) ?? "";
    operations.push(operation);
    const body =
      operation === "hello"
        ? welcome
        : operation === "relay-grant"
          ? grant
          : { error: "unexpected" };
    return new Response(JSON.stringify(body), {
      status: operation === "hello" || operation === "relay-grant" ? 200 : 404,
    });
  }) as typeof fetch;
  globalThis.WebSocket = fakeWebSocket(
    frames,
    dialed,
  ) as unknown as typeof WebSocket;
  const controller = new AbortController();
  const logs: string[] = [];
  let relay: { readonly running: Promise<unknown> } | undefined;
  try {
    startOwnedRelayContact(
      {
        bearer: "test-bearer",
        siteUrl: "https://edge.invalid",
        log: (line) => logs.push(line),
      },
      { agent: "codex", version: "1.0.0" },
      "app-server",
      claim,
      binding,
      controller.signal,
      () => performance.now() + 60_000,
      (started) => {
        relay = started;
      },
    );
    await pollUntil(
      () => frames.some((frame) => frame.type === "session_liveness"),
      "a session liveness frame",
      { ms: 5_000 },
    );
    expect(operations.slice(0, 2)).toEqual(["hello", "relay-grant"]);
    expect(dialed).toHaveLength(1);
    expect(frames.find((frame) => frame.type === "session_liveness")).toEqual({
      v: 1,
      type: "session_liveness",
      hub: { kind: "session", id: "conv-1" },
      run: 7,
    });
    expect(logs).toEqual([]);
  } finally {
    controller.abort();
    await relay?.running.catch(() => {});
  }
});

test("codexOwnedProfile preserves policyLevel never and read-only sandbox across start and reopen", async () => {
  const profile = codexOwnedProfile({
    command: () => ["codex"] as const,
    permissions: () => ({
      sandbox: "workspace-write",
      approvalPolicy: "on-request",
    }),
    instructions: async () => undefined,
  });
  let openedOptions: unknown;
  const started = await profile.start(
    {
      operationId: "op-1",
      ownerDeviceId: "machine-1",
      daemonBootId: "boot-1",
      protocolVersion: 1,
      requiredCapabilities: [],
      configuration: { revision: 1 },
      trigger: "start-session",
      target: {
        conversationId: "conv-1",
        epoch: 1,
        requestedAgent: "codex",
        transport: "app-server",
        projectPath: "/repo",
        isolation: { sandbox: "workspace-write", policyLevel: "never" },
      },
    },
    async (spec) => {
      openedOptions = spec.options;
      return { getCheckpoint: () => "thread-never" } as never;
    },
  );
  expect(openedOptions).toMatchObject({
    sandbox: "read-only",
    approvalPolicy: "untrusted",
    policyLevel: "never",
  });
  const savedBinding: ReadyBinding = {
    ...binding,
    runtimeId: "thread-never",
    handle:
      started.result.state === "started" ? started.result.handle.handle : "",
  };
  expect(checkpointOf(savedBinding)).toEqual({
    threadId: "thread-never",
    sandbox: "read-only",
    policyLevel: "never",
  });
  const reopened = await profile.reopen(savedBinding, {
    ownerDeviceId: "machine-1",
    daemonBootId: "boot-2",
    protocolVersion: 1,
    requiredCapabilities: [],
    configuration: { revision: 1 },
    trigger: "recovery",
    target: {
      conversationId: "conv-1",
      epoch: 1,
      requestedAgent: "codex",
      transport: "app-server",
      projectPath: "/repo",
      isolation: {
        sandbox: "danger-full-access",
        policyLevel: "always_allow",
      },
    },
  });
  expect(reopened.options).toMatchObject({
    sandbox: "read-only",
    approvalPolicy: "untrusted",
    policyLevel: "never",
  });
});
