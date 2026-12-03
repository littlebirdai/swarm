import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseCanonicalEvent,
  type CanonicalEvent,
} from "@codecast/edge-contract";
import type { LocalAgentClientId } from "@codecast/agent-clients/agentClients";
import type {
  ProviderEventIterator,
  SteerRequest,
} from "@codecast/provider-contract";
import {
  observedTranscriptAdapter,
  transcriptDecoder,
} from "./observed-transcript-adapter";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function transcriptFile(name = "session.jsonl") {
  const directory = mkdtempSync(join(tmpdir(), "observed-transcript-"));
  directories.push(directory);
  return join(directory, name);
}

const claudeUser = (uuid: string, text: string) =>
  `${JSON.stringify({
    type: "user",
    uuid,
    timestamp: "2026-12-01T10:00:00.000Z",
    message: { role: "user", content: text },
  })}\n`;

const claudeAssistant = (uuid: string, text: string, stop?: string) =>
  `${JSON.stringify({
    type: "assistant",
    uuid,
    timestamp: "2026-12-01T10:00:01.000Z",
    message: {
      id: `msg-${uuid}`,
      role: "assistant",
      model: "claude-test",
      content: [{ type: "text", text }],
      ...(stop && { stop_reason: stop }),
      usage: { input_tokens: 3, output_tokens: 5 },
    },
  })}\n`;

async function read(iterator: ProviderEventIterator, count: number) {
  const events: CanonicalEvent[] = [];
  while (events.length < count) {
    const next = await iterator.next();
    if (next.done) throw new Error("stream ended early");
    const parsed = parseCanonicalEvent(next.value);
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
    events.push(parsed.value);
  }
  return events;
}

const spec = (transcript: string) => ({
  session: "session-1",
  run: 1,
  afterSeq: 0,
  transcript,
});

describe("observed transcript bridge", () => {
  test("streams a Claude transcript with proven turn boundaries", async () => {
    const path = transcriptFile();
    writeFileSync(path, claudeUser("u1", "fix the bug"));
    const pasted: string[] = [];
    const adapter = observedTranscriptAdapter({
      agent: "claude",
      version: "2.1.319",
      transcript: {
        pollMillis: 20,
        paste: async (request) => {
          pasted.push(request.text);
          return { status: "pasted" };
        },
      },
    });
    try {
      const opened = await adapter.observe({
        ...spec(path),
        paste: { pane_instance: 3, fencing_token: "fence" },
      });
      if (opened.status !== "opened") throw new Error(JSON.stringify(opened));
      const iterator = opened.session.events[Symbol.asyncIterator]();
      expect(
        (await read(iterator, 2)).map(({ kind, seq, turn }) => [
          kind,
          seq,
          turn,
        ]),
      ).toEqual([
        ["turn.started", 1, "u1"],
        ["message.user", 2, "u1"],
      ]);
      appendFileSync(path, claudeAssistant("a1", "done", "end_turn"));
      const tail = await read(iterator, 3);
      expect(tail.map(({ kind, turn }) => [kind, turn])).toEqual([
        ["message.assistant", "u1"],
        ["usage", "u1"],
        ["turn.ended", "u1"],
      ]);
      const steer: SteerRequest = {
        expected: {
          run: 1,
          fencing_token: "fence",
          turn: null,
          pane_instance: 3,
        },
        delivery_id: "delivery-1",
        authors: [{ kind: "person", id: "person-1" }],
        input: [{ type: "text", text: "next" }],
      };
      expect(await opened.session.steer(steer)).toMatchObject({
        status: "in-doubt",
        reason: "best-effort",
      });
      expect(pasted).toEqual(["next"]);
      expect(await opened.session.close()).toEqual({ status: "closed" });
      expect(await iterator.next()).toEqual({ done: true, value: undefined });
    } finally {
      await adapter.dispose();
    }
  });

  test("resumes a Claude turn from a checkpoint without a new turn start", async () => {
    const path = transcriptFile();
    writeFileSync(path, claudeUser("u1", "fix the bug"));
    const adapter = observedTranscriptAdapter({
      agent: "claude",
      version: "2.1.319",
      transcript: { pollMillis: 20 },
    });
    try {
      const first = await adapter.observe(spec(path));
      if (first.status !== "opened") throw new Error(JSON.stringify(first));
      await read(first.session.events[Symbol.asyncIterator](), 2);
      const checkpoint = first.session.checkpointAt(2);
      await first.session.close();
      appendFileSync(path, claudeAssistant("a1", "done", "end_turn"));
      const resumed = await adapter.observe({
        ...spec(path),
        afterSeq: 2,
        checkpoint,
      });
      if (resumed.status !== "opened") throw new Error(JSON.stringify(resumed));
      const iterator = resumed.session.events[Symbol.asyncIterator]();
      expect(
        (await read(iterator, 3)).map(({ kind, seq, turn }) => [
          kind,
          seq,
          turn,
        ]),
      ).toEqual([
        ["message.assistant", 3, "u1"],
        ["usage", 4, "u1"],
        ["turn.ended", 5, "u1"],
      ]);
      await resumed.session.close();
    } finally {
      await adapter.dispose();
    }
  });

  test("follows a rotated file without repeating records", async () => {
    const path = transcriptFile();
    writeFileSync(path, claudeUser("u1", "first"));
    const adapter = observedTranscriptAdapter({
      agent: "claude",
      version: "2.1.319",
      transcript: { pollMillis: 20 },
    });
    try {
      const opened = await adapter.observe(spec(path));
      if (opened.status !== "opened") throw new Error(JSON.stringify(opened));
      const iterator = opened.session.events[Symbol.asyncIterator]();
      await read(iterator, 2);
      renameSync(path, `${path}.1`);
      writeFileSync(
        path,
        claudeUser("u1", "first") + claudeAssistant("a1", "second", "end_turn"),
      );
      expect(
        (await read(iterator, 3)).map(({ kind, seq }) => [kind, seq]),
      ).toEqual([
        ["message.assistant", 3],
        ["usage", 4],
        ["turn.ended", 5],
      ]);
      await opened.session.close();
    } finally {
      await adapter.dispose();
    }
  });

  test("re-decodes a Gemini document and emits only new messages", async () => {
    const path = transcriptFile("session.json");
    const session = (messages: object[]) =>
      JSON.stringify({
        sessionId: "g",
        projectHash: "p",
        startTime: "2026-12-01T10:00:00.000Z",
        lastUpdated: "2026-12-01T10:00:00.000Z",
        messages,
      });
    const user = {
      id: "g1",
      type: "user",
      content: "hello",
      timestamp: "2026-12-01T10:00:00.000Z",
    };
    writeFileSync(path, session([user]));
    const adapter = observedTranscriptAdapter({
      agent: "gemini",
      version: "0.1.0",
      transcript: { pollMillis: 20 },
    });
    try {
      const opened = await adapter.observe(spec(path));
      if (opened.status !== "opened") throw new Error(JSON.stringify(opened));
      const iterator = opened.session.events[Symbol.asyncIterator]();
      expect(
        (await read(iterator, 1)).map(({ kind, turn }) => [kind, turn]),
      ).toEqual([["message.user", null]]);
      writeFileSync(
        path,
        session([
          user,
          {
            id: "g2",
            type: "gemini",
            content: "hi there",
            timestamp: "2026-12-01T10:00:01.000Z",
          },
        ]),
      );
      const [reply] = await read(iterator, 1);
      expect(reply).toMatchObject({
        kind: "message.assistant",
        seq: 2,
        body: { text: "hi there" },
      });
      await opened.session.close();
    } finally {
      await adapter.dispose();
    }
  });

  test("gives every transcript-observed agent a decoder", () => {
    const agents: LocalAgentClientId[] = [
      "claude",
      "codex",
      "grok",
      "gemini",
      "opencode",
      "cursor",
      "pi",
      "muse",
      "antigravity",
    ];
    expect(
      agents.map((agent) => [agent, transcriptDecoder(agent).framing]),
    ).toEqual([
      ["claude", "lines"],
      ["codex", "lines"],
      ["grok", "document"],
      ["gemini", "document"],
      ["opencode", "document"],
      ["cursor", "document"],
      ["pi", "document"],
      ["muse", "document"],
      ["antigravity", "document"],
    ]);
    for (const agent of agents)
      expect(transcriptDecoder(agent).decode("")).toEqual([]);
  });

  test("keeps transcript IDs stable when a document is decoded again", () => {
    const decoder = transcriptDecoder("gemini");
    const text = JSON.stringify({
      messages: [
        {
          type: "user",
          content: "same",
          timestamp: "2026-12-01T10:00:00.000Z",
        },
        {
          type: "user",
          content: "same",
          timestamp: "2026-12-01T10:00:02.000Z",
        },
      ],
    });
    const first = decoder.decode(text).map(({ id }) => id);
    expect(first).toHaveLength(2);
    expect(new Set(first).size).toBe(2);
    expect(decoder.decode(text).map(({ id }) => id)).toEqual(first);
  });
});
