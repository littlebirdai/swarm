import { ownedBootRow } from "../test-helpers/execution-boot.testkit";
import { expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { placeConversation } from "./cloud";
import { enqueuePendingMessage } from "./pendingMessages";

const user = "users_1" as any;
const online = Date.now();

function world() {
  return makeFakeDb({
    execution_daemon_boots: [ownedBootRow(user, "box")],
    users: [{ _id: user }],
    devices: [
      {
        _id: "dev_host",
        user_id: user,
        device_id: "box",
        label: "Linux - ip-1-2-3-4",
        platform: "linux",
        is_remote: true,
        last_seen: online,
      },
    ],
    conversations: [
      {
        _id: "conv_1",
        user_id: user,
        session_id: "sess",
        agent_type: "claude_code",
        project_path: "/Users/me/app",
        cloud_placement: "pending",
        cloud_placement_token: "tok",
      },
    ],
    daemon_commands: [],
    pending_messages: [],
  });
}

const place = (db: any, extra: Record<string, unknown>) =>
  (placeConversation as any)._handler(
    {
      db,
      auth: {
        getUserIdentity: async () => ({ subject: `${user}|session` }),
      },
    },
    {
      conversation_id: "conv_1",
      device_id: "box",
      project_path: "/home/ubuntu/work/app",
      expect_token: "tok",
      ...extra,
    },
  );

test("a message queued while the session waits for its host joins the fenced queue when placement starts it", async () => {
  const db = world();
  await enqueuePendingMessage({ db } as any, await db.get("conv_1"), user, {
    content: "start on the parser",
    client_id: "queued-before-placement",
  });
  expect(await place(db, { start: true })).toMatchObject({ placed: true });
  expect(await db.get("conv_1")).toMatchObject({
    execution_protocol_state: "fenced",
  });
  expect(db._tables.pending_messages).toMatchObject([
    {
      content: "start on the parser",
      delivery_id: "queued-before-placement",
      execution_epoch: 1,
      conversation_sequence: 1,
      delivery_status: "pending",
    },
  ]);
  expect(db._tables.daemon_commands).toEqual([]);
});

test("a placement without start that carries a prompt starts the session on the fenced rail", async () => {
  const db = world();
  expect(
    await place(db, { start: false, prompt: "review the open PR" }),
  ).toMatchObject({ placed: true });
  expect(await db.get("conv_1")).toMatchObject({
    execution_protocol_state: "fenced",
    owner_device_id: "box",
  });
  expect(db._tables.execution_bindings).toMatchObject([
    { conversation_id: "conv_1", owner_device_id: "box" },
  ]);
  expect(db._tables.pending_messages).toMatchObject([
    {
      content: "review the open PR",
      execution_epoch: 1,
      conversation_sequence: 1,
    },
  ]);
});
