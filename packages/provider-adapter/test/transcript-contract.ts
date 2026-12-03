import type {
  ProviderEffect,
  ProviderFixture,
} from "@codecast/provider-contract/test";
import type { SteerRequest } from "@codecast/provider-contract";
import { createProviderAdapter, type TranscriptDecoder } from "../src";
import {
  entry,
  fakeTranscriptFiles,
  line,
  pasteFence,
  type FakeRecord,
} from "./transcript-fixture";

const bufferCapacity = 32;
const scope = { session: "session-1", run: 1, afterSeq: 4 };
const activeTurn = "turn-1";

export function transcriptContract(): ProviderFixture {
  const files = fakeTranscriptFiles();
  const effects: ProviderEffect[] = [];
  const decoded = new Set<string>();
  const blocked = Promise.withResolvers<void>();
  let path = "";
  let opens = 0;
  let records = 0;
  let fault: Error | undefined;

  const decoder: TranscriptDecoder = {
    framing: "lines",
    provesTurns: true,
    decode(text) {
      const record = JSON.parse(text) as FakeRecord;
      decoded.add(record.id);
      if (record.index === bufferCapacity) setImmediate(blocked.resolve);
      if (record.kind === "defect") throw fault;
      return [entry(record)];
    },
  };

  const adapter = createProviderAdapter({
    provider: { agent: "transcript-fixture", version: "1.0.0" },
    retainRaw: () => {},
    transcript: {
      reader: files.reader,
      decoder: () => decoder,
      pollMillis: 20,
      paste: async () => {
        effects.push("steer");
        return { status: "pasted" };
      },
    },
  });

  const handled = async (id: string, terminal: boolean) => {
    for (;;) {
      if (files.watchCloses() > 0 || files.watcherCount(path) === 0) return;
      if (terminal && decoded.has(id)) {
        await new Promise((resolve) => setImmediate(resolve));
        return;
      }
      const next = files.nextIdentify();
      if (decoded.has(id)) return next;
      await Promise.race([
        next,
        new Promise((resolve) => setTimeout(resolve, 5)),
      ]);
    }
  };

  const append = (record: Omit<FakeRecord, "id">) => {
    const id = `record-${++records}`;
    files.append(path, line({ ...record, id }));
    return handled(
      id,
      record.kind === "session.ended" || record.kind === "defect",
    );
  };

  const steer: SteerRequest = {
    expected: {
      run: scope.run,
      fencing_token: pasteFence.fencing_token,
      turn: null,
      pane_instance: pasteFence.pane_instance,
    },
    delivery_id: "delivery-1",
    authors: [{ kind: "person", id: "person-1" }],
    input: [{ type: "text", text: "hello" }],
  };

  return {
    adapter,
    mode: "observe",
    scope,
    steer,
    interrupt: {
      expected: {
        run: scope.run,
        fencing_token: pasteFence.fencing_token,
        turn: activeTurn,
      },
    },
    answer: {
      expected: {
        run: scope.run,
        fencing_token: pasteFence.fencing_token,
        prompt_id: "prompt-1",
      },
      by: { kind: "person", id: "person-1" },
      answer: { decision: "allow" },
    },
    orderedEvents: [
      { kind: "message.assistant", body: { message_id: "m", text: "first" } },
      { kind: "message.user", body: { text: "second", authors: [] } },
    ],
    nonReceiptDelivery: {
      status: "in-doubt",
      reason: "best-effort",
      code: "paste-unconfirmed",
      message: "A pane paste cannot prove which delivery the agent consumed",
    },
    interruptOutcome: { status: "unsupported", requires: "interrupt" },
    answerOutcome: { status: "unsupported", requires: "prompts" },
    bufferCapacity,
    async open(next) {
      path = `/transcripts/${++opens}.jsonl`;
      files.create(path, "", true);
      const ready = files.nextIdentify();
      const opened = await adapter.observe({
        ...next,
        transcript: path,
        paste: pasteFence,
      });
      if (opened.status === "opened") await ready;
      return opened;
    },
    resumeSpec: (checkpoint) => ({
      ...scope,
      cwd: "/",
      fencing_token: pasteFence.fencing_token,
      checkpoint,
    }),
    sendEvent(index) {
      return index % 2 === 0
        ? append({
            kind: "assistant",
            text: "first",
            message: "m",
            index,
          }).then(() => {})
        : append({ kind: "user", text: "second", index }).then(() => {});
    },
    backpressure: { kind: "block", wait: () => blocked.promise },
    async atActiveTurn(run) {
      await append({ kind: "turn.started", turn: activeTurn });
      try {
        return await run();
      } finally {
        await append({ kind: "turn.ended", turn: activeTurn });
      }
    },
    atPendingPrompt: (run) => run(),
    async processExit() {
      await append({ kind: "session.ended" });
    },
    async streamDefect(error) {
      fault = error;
      await append({ kind: "defect" });
    },
    failClose() {
      const message = "fixture watch close failed";
      files.failWatchClose(new Error(message));
      return { status: "failed", code: "transcript-watch-close", message };
    },
    effects: () => effects,
    releases: () => files.watchCloses(),
  };
}
