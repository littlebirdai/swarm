import {
  boundedLineReader,
  createGuestRealm,
  encodeLine,
  type GuestRealm,
} from "@codecast/ext-runner/isolation";
import {
  HOST_METHODS,
  type HostChildMessage,
  type HostChildStart,
  type HostParentMessage,
} from "./host-protocol";

const MAX_PARENT_LINE_BYTES = 32 * 1024 * 1024;

function send(message: HostChildMessage): void {
  process.stdout.write(encodeLine(message));
}

const pending = new Map<
  number,
  { resolve: (body: string) => void; reject: (error: Error) => void }
>();
const queued: Extract<HostParentMessage, { t: "invoke" }>[] = [];
let nextCall = 1;
let realm: GuestRealm | undefined;
let starting = false;
let now = 0;

function invoke(
  message: Extract<HostParentMessage, { t: "invoke" }>,
  guest: GuestRealm,
): void {
  now = message.now;
  guest.invoke("call", message.name, message.payload).then((outcome) => {
    if (outcome.type === "done")
      send({ t: "result", id: message.id, ok: true, body: outcome.value });
    else if (outcome.type === "error")
      send({ t: "result", id: message.id, ok: false, body: outcome.message });
    else
      send({
        t: "exceeded",
        reason:
          outcome.type === "memory"
            ? "Guest memory limit exceeded"
            : "Guest CPU turn limit exceeded",
      });
  });
}

async function start(message: HostChildStart): Promise<void> {
  now = message.now;
  const guest = await createGuestRealm({
    kinds: ["call"],
    methods: HOST_METHODS,
    ctxData: {},
    clock: () => now,
    cpuBudgetMs: Number.POSITIVE_INFINITY,
    turnBudgetMs: Math.max(1, message.turnTimeoutMs),
    maxMemoryBytes: message.maxGuestMemoryBytes,
    call: (method, args) =>
      new Promise((resolve, reject) => {
        const id = nextCall++;
        pending.set(id, { resolve, reject });
        send({ t: "call", id, method, args });
      }),
    log: (text) => send({ t: "log", text }),
    onHalt: (kind) => {
      if (realm)
        send({
          t: "exceeded",
          reason:
            kind === "memory"
              ? "Guest memory limit exceeded"
              : "Guest CPU turn limit exceeded",
        });
    },
  });
  const loaded = guest.load(message.source);
  if (!loaded.ok) {
    const reason =
      loaded.outcome.type === "error"
        ? loaded.outcome.message
        : `Extension ${loaded.outcome.type} while loading`;
    process.stderr.write(`${reason}\n`);
    process.exit(1);
  }
  realm = guest;
  const beat = () => send({ t: "heartbeat", rss: process.memoryUsage().rss });
  setInterval(beat, Math.max(10, message.heartbeatIntervalMs));
  beat();
  send({ t: "ready" });
  for (const waiting of queued.splice(0)) invoke(waiting, guest);
}

const read = boundedLineReader(
  MAX_PARENT_LINE_BYTES,
  (line) => {
    const message = JSON.parse(line) as HostParentMessage;
    switch (message.t) {
      case "start":
        if (starting) return;
        starting = true;
        start(message).catch(() => process.exit(1));
        return;
      case "invoke":
        if (realm) invoke(message, realm);
        else queued.push(message);
        return;
      case "reply": {
        const waiter = pending.get(message.id);
        if (!waiter) return;
        pending.delete(message.id);
        if (message.ok) waiter.resolve(message.body);
        else waiter.reject(new Error(message.body));
        return;
      }
    }
  },
  () => process.exit(2),
);

for await (const chunk of Bun.stdin.stream()) read(chunk);
