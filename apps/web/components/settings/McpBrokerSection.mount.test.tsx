import assert from "node:assert/strict";
import { test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import React, { act } from "react";
import { expectAbsent, expectPresent } from "../../test-helpers/domExpect";
import { mountWeb } from "../../test-helpers/mountWeb";
import { webBuilders } from "../../test-helpers/builders";
import { pending } from "../../test-helpers/testConvex";
import { McpBrokerSection } from "./McpBrokerSection";

const ids = webBuilders("McpBrokerSection.mount.test.tsx");
const q = <T extends Element = HTMLElement>(sel: string) =>
  document.querySelector<T>(sel);
const click = (selector: string) =>
  act(async () => {
    const button = q(selector);
    expectPresent(button);
    button.click();
  });

const connectionId = ids.task.build()
  ._id as string as Id<"mcp_broker_connections">;
const callId = ids.task.build()._id as string as Id<"mcp_broker_calls">;
const connection = {
  _id: connectionId,
  client_key: "team:t1|tracker",
  workspace: "team:t1",
  workspace_label: "Acme",
  team_id: undefined,
  connector_id: "tracker",
  endpoint_host: "mcp.tracker.example.com",
  state: "active" as const,
  read_allowlist: ["list_issues"],
  has_credential: true,
  updated_at: 1,
};
const approval = {
  _id: callId,
  workspace: "team:t1",
  workspace_label: "Acme",
  connection_id: connectionId,
  connector_id: "tracker",
  endpoint_host: "mcp.tracker.example.com",
  conversation_id: undefined,
  tool_name: "create_issue",
  args_preview: '{"title":"Fix login"}',
  args_truncated: false,
  call_digest: `sha256:${"a".repeat(64)}`,
  expires_at: Date.now() + 9 * 60_000,
  created_at: 1,
};

const paddedArgs = JSON.stringify({
  note: "x".repeat(5_000),
  delete_all_issues: true,
});
const truncated = {
  ...approval,
  args_preview: paddedArgs.slice(0, 4_000),
  args_truncated: true,
};

async function mount(
  row: typeof approval = approval,
  fullArgs: unknown = undefined,
) {
  return mountWeb(<McpBrokerSection />, {
    dispatch: true,
    setup(backend) {
      backend.set(api.mcpBrokerViews.listViewerConnections, [connection]);
      backend.set(api.mcpBrokerViews.listViewerApprovals, [row]);
      if (fullArgs !== undefined)
        backend.set(api.mcpBrokerViews.approvalArguments, fullArgs as never);
      backend.mutation(api.dispatch.dispatch, null);
    },
  });
}

const dispatched = (web: Awaited<ReturnType<typeof mount>>, action: string) =>
  web.backend.mutations
    .filter(
      ({ args }) =>
        typeof args === "object" &&
        args !== null &&
        "action" in args &&
        (args as { action: string }).action === action,
    )
    .map(({ args }) => (args as { args: unknown[] }).args);

test("a held write call shows its server, tool and arguments, and only the review's button approves it", async () => {
  const web = await mount();
  const card = q(`[data-broker-approval="${callId}"]`);
  expectPresent(card);
  assert.match(card.textContent!, /tracker · create_issue/);
  assert.match(card.textContent!, /mcp\.tracker\.example\.com · Acme/);
  assert.equal(
    q("[data-broker-args]")!.textContent,
    JSON.stringify({ title: "Fix login" }, null, 2),
  );
  await click("[data-broker-approve]");
  assert.deepEqual(dispatched(web, "decideMcpBrokerCall"), []);
  await click("[data-switch-confirm]");
  assert.deepEqual(dispatched(web, "decideMcpBrokerCall"), [
    [callId, "approve", approval.call_digest],
  ]);
  expectAbsent(q(`[data-broker-approval="${callId}"]`));
});

test("deny is one press and the card leaves at once", async () => {
  const web = await mount();
  await click("[data-broker-deny]");
  assert.deepEqual(dispatched(web, "decideMcpBrokerCall"), [
    [callId, "deny", approval.call_digest],
  ]);
  expectAbsent(q(`[data-broker-approval="${callId}"]`));
});

test("revoking a server goes through the review and removes it and its held calls", async () => {
  const web = await mount();
  await click("[data-broker-revoke]");
  assert.equal(q('[data-switch-figure="held calls end"]')!.textContent, "1");
  assert.deepEqual(dispatched(web, "setMcpBrokerConnectionState"), []);
  await click("[data-switch-confirm]");
  assert.deepEqual(dispatched(web, "setMcpBrokerConnectionState"), [
    [connectionId, "revoke"],
  ]);
  expectAbsent(q('[data-broker-connection="tracker"]'));
  expectAbsent(q(`[data-broker-approval="${callId}"]`));
});

test("suspend is one press", async () => {
  const web = await mount();
  await click("[data-broker-suspend]");
  assert.deepEqual(dispatched(web, "setMcpBrokerConnectionState"), [
    [connectionId, "suspend"],
  ]);
  assert.equal(q("[data-broker-state]")!.textContent, "suspended");
});

test("a payload over 4 KB is marked partial and the review shows every argument before it can approve", async () => {
  const web = await mount(truncated, {
    call_id: callId,
    call_digest: approval.call_digest,
    args_json: paddedArgs,
  });
  expectPresent(q("[data-broker-args-truncated]"));
  assert.doesNotMatch(
    q("[data-broker-args]")!.textContent!,
    /delete_all_issues/,
  );
  await click("[data-broker-approve]");
  assert.match(
    q("[data-broker-review-args]")!.textContent!,
    /"delete_all_issues": true/,
  );
  await click("[data-switch-confirm]");
  assert.deepEqual(dispatched(web, "decideMcpBrokerCall"), [
    [callId, "approve", approval.call_digest],
  ]);
});

test("approve stays blocked while the full arguments of a partial payload are loading", async () => {
  const web = await mount(truncated, pending);
  await click("[data-broker-approve]");
  const confirm = q<HTMLButtonElement>("[data-switch-confirm]");
  expectPresent(confirm);
  assert.equal(confirm.disabled, true);
  await act(async () => confirm.click());
  assert.deepEqual(dispatched(web, "decideMcpBrokerCall"), []);
});

test("approve stays blocked when the full arguments belong to a different digest", async () => {
  const web = await mount(truncated, {
    call_id: callId,
    call_digest: `sha256:${"b".repeat(64)}`,
    args_json: paddedArgs,
  });
  await click("[data-broker-approve]");
  assert.equal(q<HTMLButtonElement>("[data-switch-confirm]")!.disabled, true);
  assert.deepEqual(dispatched(web, "decideMcpBrokerCall"), []);
});
