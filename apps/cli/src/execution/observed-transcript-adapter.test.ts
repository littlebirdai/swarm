import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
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
import { readFileSync } from "node:fs";
import type { TranscriptEntry } from "@codecast/provider-adapter";
import { parseGrokSessionFile, type ParsedMessage } from "../parser.js";
import {
  nodeTranscriptReader,
  observedTranscriptAdapter,
  transcriptDecoder,
  transcriptProjector,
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
      expect(transcriptDecoder(agent).decode("", { offset: 0 })).toEqual([]);
    expect(
      agents.filter((agent) => transcriptDecoder(agent).provesTurns),
    ).toEqual(["claude", "grok", "pi"]);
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
    const first = decoder.decode(text, { offset: 0 }).map(({ id }) => id);
    expect(first).toHaveLength(2);
    expect(new Set(first).size).toBe(2);
    expect(decoder.decode(text, { offset: 0 }).map(({ id }) => id)).toEqual(
      first,
    );
  });
});

function canonical(entries: readonly TranscriptEntry[]) {
  return entries.map((entry, index) => {
    const parsed = parseCanonicalEvent({
      ...entry.payload,
      v: 1,
      source: "observed",
      session: "session-1",
      run: 1,
      at: 1,
      turn: entry.turn,
      seq: index + 1,
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
    return parsed.value;
  });
}

const claudeLine = (record: object) => JSON.stringify(record);

describe("observed transcript projection", () => {
  test("emits a call before its result and fills empty tool fields", () => {
    const message: ParsedMessage = {
      uuid: "m1",
      role: "assistant",
      content: "",
      timestamp: 1,
      toolCalls: [{ id: "", name: "", input: {} }],
      toolResults: [{ toolUseId: "", content: "done" }],
    };
    expect(
      canonical(transcriptProjector("gemini")([message])).map(
        ({ kind, body }) => [kind, "call_id" in body ? body.call_id : ""],
      ),
    ).toEqual([
      ["tool.call", "m1:call:0"],
      ["tool.result", "m1:result:0"],
    ]);
  });

  test("closes Claude turns on an interrupt and on a new prompt", () => {
    const decoder = transcriptDecoder("claude");
    const decode = (record: object, offset: number) =>
      decoder.decode(claudeLine(record), { offset });
    const kinds = (entries: readonly TranscriptEntry[]) =>
      entries.map(({ payload, turn }) => [payload.kind, turn]);
    expect(
      kinds(
        decode(
          {
            type: "user",
            uuid: "u1",
            message: { role: "user", content: "one" },
          },
          0,
        ),
      ),
    ).toEqual([
      ["turn.started", "u1"],
      ["message.user", "u1"],
    ]);
    expect(
      kinds(
        decode(
          {
            type: "attachment",
            uuid: "q1",
            attachment: { type: "queued_command", prompt: "more" },
          },
          10,
        ),
      ).filter(([kind]) => kind === "turn.started" || kind === "turn.ended"),
    ).toEqual([]);
    expect(
      kinds(
        decode(
          {
            type: "user",
            uuid: "i1",
            message: { role: "user", content: "[Request interrupted by user]" },
          },
          20,
        ),
      ),
    ).toEqual([["turn.ended", "u1"]]);
    decode(
      { type: "user", uuid: "u2", message: { role: "user", content: "two" } },
      30,
    );
    expect(
      kinds(
        decode(
          {
            type: "user",
            uuid: "u3",
            message: { role: "user", content: "three" },
          },
          40,
        ),
      ),
    ).toEqual([
      ["turn.ended", "u2"],
      ["turn.started", "u3"],
      ["message.user", "u3"],
    ]);
  });

  test("reports Claude usage only from the final record of a message", () => {
    const decoder = transcriptDecoder("claude");
    const assistant = (stop: string | undefined, output: number) =>
      claudeLine({
        type: "assistant",
        uuid: `a-${output}`,
        message: {
          id: "msg-1",
          role: "assistant",
          model: "claude-test",
          content: [{ type: "text", text: `part ${output}` }],
          ...(stop && { stop_reason: stop }),
          usage: { input_tokens: -4, output_tokens: output + 0.5 },
        },
      });
    const usage = (entries: readonly TranscriptEntry[]) =>
      entries.filter(({ payload }) => payload.kind === "usage");
    expect(
      usage(decoder.decode(assistant(undefined, 1), { offset: 0 })),
    ).toEqual([]);
    expect(
      canonical(
        usage(decoder.decode(assistant("tool_use", 9), { offset: 10 })),
      ),
    ).toMatchObject([
      {
        kind: "usage",
        body: { input_tokens: 0, output_tokens: 9, model: "claude-test" },
      },
    ]);
  });

  test("derives fallback IDs from the line position", () => {
    const record = claudeLine({
      type: "user",
      message: { role: "user", content: "yes" },
    });
    const ids = (offset: number) =>
      transcriptDecoder("claude")
        .decode(record, { offset })
        .map(({ id }) => id);
    expect(ids(0)).toEqual(ids(0));
    expect(ids(0)).not.toEqual(ids(64));
  });

  test("emits a streamed Grok message once it settles", async () => {
    const recorded = readFileSync(
      join(import.meta.dir, "../__fixtures__/grok/linear-tools.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n");
    const path = transcriptFile("updates.jsonl");
    writeFileSync(path, "");
    const adapter = observedTranscriptAdapter({
      agent: "grok",
      version: "1.0.13",
      transcript: { pollMillis: 10 },
    });
    try {
      const opened = await adapter.observe(spec(path));
      if (opened.status !== "opened") throw new Error(JSON.stringify(opened));
      const iterator = opened.session.events[Symbol.asyncIterator]();
      const expected = parseGrokSessionFile(recorded.join("\n")).filter(
        (message) =>
          message.role === "assistant" && message.content.trim().length > 0,
      );
      for (let count = 1; count <= recorded.length; count++) {
        writeFileSync(path, `${recorded.slice(0, count).join("\n")}\n`);
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      const replies: string[] = [];
      while (replies.length < expected.length) {
        const [event] = await read(iterator, 1);
        if (event?.kind === "message.assistant") replies.push(event.body.text);
      }
      expect(replies).toEqual(expected.map(({ content }) => content));
      await opened.session.close();
    } finally {
      await adapter.dispose();
    }
  });

  test("emits a streamed OpenCode message once it completes", async () => {
    const path = transcriptFile("session.json");
    const snapshot = (text: string, completed?: number) =>
      JSON.stringify({
        messages: [
          {
            info: {
              id: "o1",
              role: "user",
              time: { created: 1, completed: 1 },
            },
            parts: [{ type: "text", text: "hi" }],
          },
          {
            info: {
              id: "o2",
              role: "assistant",
              time: { created: 2, completed },
            },
            parts: [{ type: "text", text }],
          },
        ],
      });
    writeFileSync(path, snapshot("Hel"));
    const adapter = observedTranscriptAdapter({
      agent: "opencode",
      version: "1.0.0",
      transcript: { pollMillis: 10 },
    });
    try {
      const opened = await adapter.observe(spec(path));
      if (opened.status !== "opened") throw new Error(JSON.stringify(opened));
      const iterator = opened.session.events[Symbol.asyncIterator]();
      expect((await read(iterator, 1)).map(({ kind }) => kind)).toEqual([
        "message.user",
      ]);
      writeFileSync(path, snapshot("Hello, wor"));
      await new Promise((resolve) => setTimeout(resolve, 30));
      writeFileSync(path, snapshot("Hello, world", 3));
      const [reply] = await read(iterator, 1);
      expect(reply).toMatchObject({
        kind: "message.assistant",
        seq: 2,
        body: { message_id: "o2", text: "Hello, world" },
      });
      await opened.session.close();
    } finally {
      await adapter.dispose();
    }
  });

  test("preserves an active Claude turn across a multi-turn rotation replay", async () => {
    const path = transcriptFile("claude-rotate.jsonl");
    const u1 = claudeLine({
      type: "user",
      uuid: "u1",
      message: { role: "user", content: "first" },
    });
    const a1 = claudeLine({
      type: "assistant",
      uuid: "a1",
      message: {
        id: "m1",
        role: "assistant",
        model: "claude-test",
        content: [{ type: "text", text: "done one" }],
        stop_reason: "end_turn",
      },
    });
    const u2 = claudeLine({
      type: "user",
      uuid: "u2",
      message: { role: "user", content: "second" },
    });
    const a2 = claudeLine({
      type: "assistant",
      uuid: "a2",
      message: {
        id: "m2",
        role: "assistant",
        model: "claude-test",
        content: [{ type: "text", text: "done two" }],
        stop_reason: "end_turn",
      },
    });
    writeFileSync(path, `${[u1, a1, u2].join("\n")}\n`);
    const adapter = observedTranscriptAdapter({
      agent: "claude",
      version: "1.0.0",
      transcript: { pollMillis: 10 },
    });
    try {
      const opened = await adapter.observe(spec(path));
      if (opened.status !== "opened") throw new Error(JSON.stringify(opened));
      const iterator = opened.session.events[Symbol.asyncIterator]();
      const initial = await read(iterator, 6);
      expect(initial.map(({ kind, turn }) => [kind, turn])).toEqual([
        ["turn.started", "u1"],
        ["message.user", "u1"],
        ["message.assistant", "u1"],
        ["turn.ended", "u1"],
        ["turn.started", "u2"],
        ["message.user", "u2"],
      ]);
      const rotated = transcriptFile("claude-rotate-next.jsonl");
      writeFileSync(rotated, `${[u1, a1, u2, a2].join("\n")}\n`);
      renameSync(rotated, path);
      const after = await read(iterator, 2);
      expect(after.map(({ kind, turn }) => [kind, turn])).toEqual([
        ["message.assistant", "u2"],
        ["turn.ended", "u2"],
      ]);
      expect(after[1]).toMatchObject({
        kind: "turn.ended",
        turn: "u2",
        body: { reason: "end_turn" },
      });
      await opened.session.close();
    } finally {
      await adapter.dispose();
    }
  });

  test("starts watching a directory once it appears", async () => {
    const parent = transcriptFile("later");
    const path = join(parent, "session.jsonl");
    const changed = Promise.withResolvers<void>();
    const watch = nodeTranscriptReader(10).watch(path, () => changed.resolve());
    try {
      mkdirSync(parent);
      await changed.promise;
    } finally {
      await watch.close();
    }
  });
});
