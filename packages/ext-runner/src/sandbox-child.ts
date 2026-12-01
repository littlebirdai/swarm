import { createGuestRealm, type GuestOutcome } from "./guest-realm";
import { boundedLineReader, encodeLine } from "./ndjson";
import {
  ENTRY_KINDS,
  RUNNER_METHODS,
  type ChildMessage,
  type ChildStartMessage,
  type ParentReply,
} from "./protocol";

const MAX_PARENT_LINE_BYTES = 32 * 1024 * 1024;

function send(message: ChildMessage): void {
  process.stdout.write(encodeLine(message));
}

const pending = new Map<
  number,
  { resolve: (body: string) => void; reject: (error: Error) => void }
>();
let nextId = 1;
let started = false;

function report(outcome: Exclude<GuestOutcome, { type: "done" }>): void {
  if (outcome.type === "error") send({ t: "error", message: outcome.message });
  else send({ t: outcome.type });
}

async function start(message: ChildStartMessage): Promise<void> {
  const realm = await createGuestRealm({
    kinds: ENTRY_KINDS,
    methods: RUNNER_METHODS,
    ctxData: {
      now: message.now,
      entry: { kind: message.kind, name: message.name },
    },
    clock: () => message.now,
    cpuBudgetMs: Math.max(1, message.cpuTimeoutMs),
    turnBudgetMs: Math.max(1, message.cpuTimeoutMs),
    maxMemoryBytes: message.maxMemoryBytes,
    call: (method, args) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        send({ t: "call", id, method, args });
      }),
    log: (text) => send({ t: "log", text }),
  });
  const loaded = realm.load(message.source);
  if (!loaded.ok) {
    report(loaded.outcome);
    return;
  }
  send({ t: "entered" });
  const outcome = await realm.invoke(
    message.kind,
    message.name,
    message.payload,
  );
  if (outcome.type === "done") send({ t: "done", value: outcome.value });
  else report(outcome);
}

const read = boundedLineReader(
  MAX_PARENT_LINE_BYTES,
  (line) => {
    const message = JSON.parse(line) as ChildStartMessage | ParentReply;
    if (message.t === "start") {
      if (started) return;
      started = true;
      start(message).catch(() =>
        send({ t: "error", message: "Sandbox runtime failed" }),
      );
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.ok) waiter.resolve(message.body);
    else waiter.reject(new Error(message.body));
  },
  () => process.exit(2),
);

for await (const chunk of Bun.stdin.stream()) read(chunk);
