import { afterAll, afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { taskCreateStub } from "../../taskStub";
import { epochDirectory } from "./protocol";
import {
  metaPatches,
  openOrigin,
  openWindow,
  signedInState,
  startClient,
  step,
  type TraceOrigin,
} from "./__tests__/trace-harness";

const RECORDED = join(
  import.meta.dir,
  "__tests__",
  "cache-traces-markers.json",
);
const recording = process.env.TRACE_RECORD === "1";
const recorded: Record<string, unknown> = recording
  ? {}
  : JSON.parse(readFileSync(RECORDED, "utf8"));
const observed: Record<string, unknown> = {};

let origin: TraceOrigin | null = null;

afterEach(async () => {
  await origin?.restore();
  origin = null;
});

afterAll(() => {
  if (recording)
    writeFileSync(RECORDED, `${JSON.stringify(observed, null, 2)}\n`);
});

function record(name: string, extra: Record<string, unknown> = {}) {
  const trace = {
    triples: origin!.triples,
    timeline: origin!.timeline,
    ...extra,
  };
  observed[name] = trace;
  if (!recording) expect(trace).toEqual(recorded[name] as typeof trace);
}

test("unsent rows of every marker family land in the generation's file", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", async () => {
    c1.setHydrating(true);
    await c1.loadCache(["currentUser", "threadUnread"]);
    c1.setHydrating(false);
  });
  await step(origin, w1, "flush+unsent", async () => {
    c1.writePatches(
      [
        ...metaPatches(),
        { op: "replace" as const, path: ["chatMessages"], value: null },
        { op: "replace" as const, path: ["tasks"], value: null },
        { op: "replace" as const, path: ["taskComments"], value: null },
      ],
      {
        ...signedInState("userA", 10),
        chatMessages: {
          "chatmsgstub-f1": {
            _id: "chatmsgstub-f1",
            client_id: "chatmsgstub-f1",
            channel_id: "ch1",
            content: "never left",
            created_at: 1,
            updated_at: 1,
            _failedAt: 2,
            _failReason: "The send failed",
          },
          "chatmsgstub-u1": {
            _id: "chatmsgstub-u1",
            client_id: "chatmsgstub-u1",
            channel_id: "ch1",
            content: "",
            attachments: [{ name: "a.png", storage_id: null }],
            created_at: 1,
            updated_at: 1,
          },
        },
        tasks: {
          temp_task_ck1: taskCreateStub("ck1", {}),
        },
        taskComments: {
          "task-1": {
            _id: "task-1",
            comments: [
              {
                _id: "temp_1",
                author: "You",
                text: "unsent note",
                created_at: 1,
              },
            ],
            as_of: 0,
            _cachedAt: 1,
          },
        },
      },
    );
    await c1.flushPersistence();
  });
  const epoch = c1.currentEpoch()!;
  const file = join(
    origin.root,
    epochDirectory(epoch).slice(1),
    "cache.sqlite3",
  );
  const g1 = new Database(file, { readonly: true });
  const stubPrefixes: Array<[string, string]> = [
    ["chatMessages", "chatmsgstub-"],
    ["chatChannels", "chatstub-"],
    ["chatReads", "chatreadstub-"],
    ["chatReactions", "chatreactstub-"],
    ["tasks", "temp_task_"],
  ];
  const stubRows = (collection: string, prefix: string) =>
    g1
      .query<{ id: string }, [string, string, string]>(
        "SELECT id FROM collection_rows WHERE collection = ? AND substr(id, 1, length(?)) = ?",
      )
      .all(collection, prefix, prefix)
      .map((row) => row.id);
  const markerRows = (collection: string, holds: (row: any) => boolean) =>
    g1
      .query<{ id: string; value: string }, [string]>(
        "SELECT id, value FROM collection_rows WHERE collection = ?",
      )
      .all(collection)
      .filter(({ value }) => {
        try {
          return holds(JSON.parse(value));
        } catch {
          return false;
        }
      })
      .map(({ id }) => id);
  const markers = {
    failedStubs: markerRows("chatMessages", (row) => !!row._failedAt),
    uploadingStubs: markerRows(
      "chatMessages",
      (row) =>
        !row._failedAt &&
        (row.attachments ?? []).some((a: any) => !a.storage_id),
    ),
    messageStubs: stubRows("chatMessages", "chatmsgstub-"),
    taskStubs: stubRows("tasks", "temp_task_"),
    threadComments: markerRows("taskComments", (row) =>
      (row.comments ?? []).some(
        (c: any) => typeof c?._id === "string" && c._id.startsWith("temp_"),
      ),
    ),
  };
  g1.close();
  record("protected-markers-on-disk", { markers });
});
