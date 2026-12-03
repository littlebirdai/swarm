import { expect, test } from "bun:test";
import type { Id } from "./_generated/dataModel";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { insertOwnedConversation } from "../test-helpers/fenced-conversation.testkit";

const token = "w".repeat(64);
const device = "watch-only-device";

async function fixture() {
  const t = serverTest();
  const ids = await t.run(async ({ db }) => {
    const now = Date.now();
    const user = await db.insert("users", { name: "Runner" });
    await db.insert("api_tokens", {
      user_id: user,
      token_hash: await hashToken(token),
      name: "cli",
      created_at: now,
      last_used_at: now,
    });
    const row = (session_id: string, updated_at: number) => ({
      user_id: user,
      owner_device_id: device,
      session_id,
      agent_type: "claude_code" as const,
      project_path: "/workspace",
      status: "active" as const,
      message_count: 0,
      is_private: true,
      started_at: now,
      updated_at,
    });
    const hosted = await db.insert("conversations", {
      ...row("hosted", now - 1),
      agent_type: "codecast",
    });
    const cloudPending = await db.insert("conversations", {
      ...row("cloud-pending", now - 2),
      cloud_placement: "pending",
    });
    const fenced = await insertOwnedConversation(db, row("fenced", now - 3));
    const watched = await db.insert("conversations", row("watched", now - 4));
    const adoptRequested = await db.insert("conversations", {
      ...row("adopt-requested", now - 5),
      watch_adopt: {
        phase: "adopt_requested",
        adopt_epoch: 1,
        updated_at: now,
      },
    });
    return { user, hosted, cloudPending, fenced, watched, adoptRequested };
  });
  return { t, ...ids };
}

async function feedRows(t: Awaited<ReturnType<typeof fixture>>["t"]) {
  const result = await t.query(api.cliFeed.feedForCLI, {
    api_token: token,
    limit: 20,
  });
  if (!result.conversations) throw new Error(String(result.error));
  return new Map(result.conversations.map((row) => [row.session_id, row]));
}

async function cliRead(
  t: Awaited<ReturnType<typeof fixture>>["t"],
  conversation_id: Id<"conversations">,
) {
  const response = await t.fetch("/cli/read", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: token, conversation_id }),
  });
  expect(response.status).toBe(200);
  return (await response.json()).conversation;
}

const admitted = { can_tell: true, watch_only: false };
const refused = { can_tell: false, watch_only: true };

test("hosted and cloud-pending sessions take remote input", async () => {
  const f = await fixture();
  const rows = await feedRows(f.t);
  expect(rows.get("hosted")).toMatchObject(admitted);
  expect(rows.get("cloud-pending")).toMatchObject(admitted);
  expect(rows.get("hosted")).not.toHaveProperty("watch_adopt_phase");
});

test("a fenced owned session takes remote input and names its protocol state", async () => {
  const f = await fixture();
  expect((await feedRows(f.t)).get("fenced")).toMatchObject({
    ...admitted,
    execution_protocol_state: "fenced",
  });
});

test("an unadopted local session is watch-only, as a person's send finds it", async () => {
  const f = await fixture();
  const rows = await feedRows(f.t);
  expect(rows.get("watched")).toMatchObject(refused);
  expect(rows.get("watched")).not.toHaveProperty("execution_protocol_state");
  expect(rows.get("adopt-requested")).toMatchObject({
    ...refused,
    watch_adopt_phase: "adopt_requested",
  });
  await expect(
    asUser(f.t, f.user).mutation(api.pendingMessages.sendMessageToSession, {
      conversation_id: f.watched,
      content: "hello",
      client_id: crypto.randomUUID(),
    }),
  ).rejects.toThrow("WATCH_ONLY_NO_INJECT");
});

test("/cli/read gives the same remote input fields as the feed", async () => {
  const f = await fixture();
  const rows = await feedRows(f.t);
  for (const [sessionId, id] of [
    ["hosted", f.hosted],
    ["cloud-pending", f.cloudPending],
    ["fenced", f.fenced],
    ["watched", f.watched],
    ["adopt-requested", f.adoptRequested],
  ] as const) {
    const feedRow = rows.get(sessionId);
    expect(await cliRead(f.t, id)).toMatchObject({
      can_tell: feedRow?.can_tell,
      watch_only: feedRow?.watch_only,
      ...(feedRow?.execution_protocol_state
        ? { execution_protocol_state: feedRow.execution_protocol_state }
        : {}),
      ...(feedRow?.watch_adopt_phase
        ? { watch_adopt_phase: feedRow.watch_adopt_phase }
        : {}),
    });
  }
  expect(await cliRead(f.t, f.watched)).toMatchObject(refused);
  expect(await cliRead(f.t, f.fenced)).toMatchObject({
    ...admitted,
    execution_protocol_state: "fenced",
  });
});
