import { afterAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Patch } from "mutative";
import { useInboxStore } from "../../../store/inboxStore";
import { applyUpdatesToStore } from "../../../store/sync-replication";
import { followerPersistencePatches } from "../../../store/followerPersistence";

const RECORDED = join(
  import.meta.dir,
  "__tests__",
  "cache-traces-follower.json",
);
const recording = process.env.TRACE_RECORD === "1";
const recorded: Record<string, unknown> = recording
  ? {}
  : JSON.parse(readFileSync(RECORDED, "utf8"));
const observed: Record<string, unknown> = {};

afterAll(() => {
  if (recording)
    writeFileSync(RECORDED, `${JSON.stringify(observed, null, 2)}\n`);
  (useInboxStore.getState() as any)._setIDBWrite(null);
});

function record(name: string, trace: Record<string, unknown>) {
  observed[name] = trace;
  if (!recording) expect(trace).toEqual(recorded[name] as typeof trace);
}

const convex = "k".repeat(32);
const received: { at: string; seen: string[]; passed: string[] }[] = [];

function wireFollowerWrite(at: string) {
  (useInboxStore.getState() as any)._setIDBWrite((patches: Patch[]) => {
    const seen = patches.map((patch) => patch.path.join("."));
    const passed = followerPersistencePatches(patches).map((patch) =>
      patch.path.join("."),
    );
    received.push({ at, seen, passed });
  });
}

test("a replicated apply reaches the write-through: the filter sees the host's patches", () => {
  wireFollowerWrite("replicated");
  const start = received.length;
  applyUpdatesToStore([
    {
      key: "sessions",
      upserts: [
        {
          _id: convex,
          session_id: `sess-${convex}`,
          title: "from host",
          updated_at: 1,
        },
      ],
    },
    {
      key: "chatMessages",
      upserts: [
        {
          _id: "cm1",
          channel_id: "ch1",
          user_id: "u1",
          content: "from host",
          created_at: 1,
        },
      ],
    },
    {
      key: "tasks",
      upserts: [
        {
          _id: `${convex}0`,
          workspace: "team:alpha",
          title: "from host",
          status: "open",
        },
      ],
    },
  ]);
  record("replicated-apply", { received: received.slice(start) });
});

test("the window's own chat-stub failure reaches the persistence filter", () => {
  wireFollowerWrite("own");
  const start = received.length;
  const stub = "chatmsgstub-f1";
  useInboxStore.setState((state: any) => ({
    chatMessages: {
      ...state.chatMessages,
      [stub]: {
        _id: stub,
        channel_id: "ch1",
        user_id: "u1",
        content: "unsent",
        created_at: 1,
      },
    },
  }));
  useInboxStore.getState().markChatSendFailed(stub, "write failed");
  expect(received.at(-1)?.passed).toEqual([
    `chatMessages.${stub}._failedAt`,
    `chatMessages.${stub}._failReason`,
  ]);
  record("own-chat-stub-failure", { received: received.slice(start) });
});
