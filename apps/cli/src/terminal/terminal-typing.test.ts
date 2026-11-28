import { expect, test } from "bun:test";
import {
  PANE_HEARTBEAT_MS,
  PANE_INPUT_POLL_MS,
} from "@codecast/daemon/terminalStream";
import {
  startTerminalTyping,
  type TerminalTypingTransport,
} from "./terminal-typing.js";
import type { TypingPane } from "./tmux-typing-pane.js";

const binding = {
  conversation_id: "conversation",
  tmux_session: "cc-typing",
  agent_started_at: 10,
};
const firstPane: TypingPane = {
  socket: "/tmp/fake-tmux",
  serverPid: "29",
  paneId: "%0",
  panePid: "30",
  watchIdentity: "cc-typing|1|29|%0|30|0",
};
const replacement = {
  ...firstPane,
  panePid: "31",
  watchIdentity: "cc-typing|1|29|%0|31|0",
};

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function clock() {
  let now = 0;
  const timers = new Map<() => void, number>();
  return {
    now: () => now,
    sleep(ms: number, signal: AbortSignal) {
      return new Promise<void>((resolve) => {
        const wake = () => {
          timers.delete(wake);
          signal.removeEventListener("abort", wake);
          resolve();
        };
        if (signal.aborted) return wake();
        timers.set(wake, now + ms);
        signal.addEventListener("abort", wake, { once: true });
      });
    },
    async advance(ms: number) {
      now += ms;
      for (const [wake, due] of timers) if (due <= now) wake();
      await flush();
    },
  };
}

type Poll = Parameters<TerminalTypingTransport["poll"]>[0];
type Reply = Awaited<ReturnType<TerminalTypingTransport["poll"]>>;
type Report = Parameters<TerminalTypingTransport["report"]>[0];
type ReportReply = Awaited<ReturnType<TerminalTypingTransport["report"]>>;
type BindingsReply = Awaited<ReturnType<TerminalTypingTransport["bindings"]>>;
const input = (data: string, pane_instance = 1, token = 7) => ({
  data,
  pane_instance,
  token,
});
const control = (
  pane_instance = 1,
  sequence = 1,
  token: number | null = 7,
) => ({
  pane_instance,
  sequence,
  token,
});

function rig(initialInstance = 0) {
  let instance = initialInstance;
  let pane: TypingPane | null = firstPane;
  let onPoll: (args: Poll) => Reply | Promise<Reply> = ({ pane_instance }) => ({
    status: "ok",
    control: control(pane_instance),
  });
  const time = clock();
  let clockRead: (() => void) | undefined;
  const reports: Parameters<TerminalTypingTransport["report"]>[0][] = [];
  const polls: Poll[] = [];
  const keys: number[][] = [];
  const nativeCalls: string[] = [];
  const bindingCalls: string[][] = [];
  let rows = [binding];
  let granted: string[] | undefined;
  let onBindings: () => BindingsReply = () => rows;
  const listeners = new Set<(ids: string[]) => void>();
  let onReport: (args: Report) => ReportReply = ({ observation }) => ({
    status: "ok",
    last_pane_instance: observation === "started" ? ++instance : instance,
  });
  const transport: TerminalTypingTransport = {
    targets(onChange) {
      listeners.add(onChange);
      onChange(granted ?? rows.map(({ conversation_id }) => conversation_id));
      return () => listeners.delete(onChange);
    },
    async bindings(ids) {
      bindingCalls.push(ids);
      return onBindings();
    },
    async report(args) {
      reports.push(args);
      return onReport(args);
    },
    async poll(args) {
      polls.push(args);
      return onPoll(args);
    },
  };
  return {
    start: () =>
      startTerminalTyping({
        ...transport,
        now: () => {
          const hook = clockRead;
          clockRead = undefined;
          hook?.();
          return time.now();
        },
        sleep: time.sleep,
        async resolve(target) {
          nativeCalls.push(target);
          return pane;
        },
        async write(_target, _pane, bytes) {
          keys.push([...bytes]);
          return true;
        },
      }),
    pollAfter: () => time.advance(PANE_INPUT_POLL_MS),
    advance: time.advance,
    reports,
    polls,
    keys,
    nativeCalls,
    bindingCalls,
    listeners,
    async grant(ids: string[]) {
      granted = ids;
      for (const listener of listeners) listener(ids);
      await flush();
    },
    onNextClockRead(hook: () => void) {
      clockRead = hook;
    },
    setPane(value: TypingPane | null) {
      pane = value;
    },
    setRows(value: typeof rows) {
      rows = value;
    },
    reportWith(value: typeof onReport) {
      onReport = value;
    },
    bindingsWith(value: typeof onBindings) {
      onBindings = value;
    },
    reply(value: typeof onPoll) {
      onPoll = value;
    },
  };
}

test("with no granted pane nothing reaches tmux or the pane transport", async () => {
  const f = rig();
  await f.grant([]);
  const stop = f.start();
  await f.advance(PANE_HEARTBEAT_MS * 10);
  expect(f.listeners.size).toBe(1);
  await stop();
  expect(f.listeners.size).toBe(0);
  expect(f.bindingCalls).toEqual([]);
  expect(f.reports).toEqual([]);
  expect(f.polls).toEqual([]);
  expect(f.nativeCalls).toEqual([]);
});

test("a grant starts the pane loop and a revoke ends it", async () => {
  const f = rig();
  await f.grant([]);
  const stop = f.start();
  try {
    await f.grant([binding.conversation_id]);
    expect(f.bindingCalls).toEqual([[binding.conversation_id]]);
    expect(f.reports).toMatchObject([
      { observation: "started", pane_instance: 0 },
    ]);
    expect(f.polls).toHaveLength(1);
    await f.advance(PANE_HEARTBEAT_MS);
    expect(f.polls).toHaveLength(2);
    await f.grant([]);
    expect(f.reports.at(-1)).toMatchObject({
      observation: "ended",
      pane_instance: 1,
    });
    const polls = f.polls.length;
    await f.advance(PANE_HEARTBEAT_MS * 10);
    expect(f.polls).toHaveLength(polls);
    expect(f.bindingCalls).toEqual([[binding.conversation_id]]);
  } finally {
    await stop();
  }
});

test("an ended lease keeps the granted pane open and writes nothing", async () => {
  const f = rig();
  f.reply(() => ({
    status: "ok",
    control: control(1, 1, 7),
    input: input("61"),
  }));
  const stop = f.start();
  try {
    await flush();
    await f.pollAfter();
    expect(f.keys).toEqual([[97]]);
    f.reply(() => ({
      status: "ok",
      control: control(1, 2, null),
      input: input("62"),
    }));
    await f.pollAfter();
    await f.advance(PANE_HEARTBEAT_MS);
    expect(f.keys).toEqual([[97]]);
    expect(f.reports.map(({ observation }) => observation)).toEqual([
      "started",
    ]);
  } finally {
    await stop();
  }
});

test("writes drained batches in order after acknowledging control, once per response", async () => {
  const f = rig();
  f.reply(() => ({ status: "ok", control: control(), input: input("ff") }));
  const stop = f.start();
  try {
    await flush();
    expect(f.reports).toMatchObject([
      {
        pane_instance: 0,
        observation: "started",
        watch_pane_instance: firstPane.watchIdentity,
      },
    ]);
    expect(f.polls[0]).not.toHaveProperty("ack");
    expect(f.keys).toEqual([]);
    const replies = ["611b", "61", "61"];
    f.reply(() => {
      const data = replies.shift();
      return {
        status: "ok",
        control: control(),
        ...(data && { input: input(data) }),
      };
    });
    for (let i = 0; i < 4; i++) await f.pollAfter();
    expect(f.polls.slice(1)).toEqual(
      Array(4).fill({
        conversation_id: binding.conversation_id,
        agent_started_at: 10,
        pane_instance: 1,
        ack: { sequence: 1, token: 7 },
      }),
    );
    expect(f.keys).toEqual([[97, 27], [97], [97]]);
  } finally {
    await stop();
  }
  expect(f.reports.at(-1)).toMatchObject({
    pane_instance: 1,
    observation: "ended",
  });
});

test("rejects stale token, pane, and control and takes a new acknowledgement after a stale poll", async () => {
  const f = rig();
  const stop = f.start();
  try {
    await flush();
    const changed = control(1, 2, 8);
    const replies: Reply[] = [
      { status: "stale" },
      { status: "ok", control: changed, input: input("ee", 1, 8) },
      { status: "ok", control: changed, input: input("ff") },
      { status: "ok", control: changed, input: input("ff", 2, 8) },
      { status: "ok", control: control(), input: input("ee") },
      { status: "ok", control: changed, input: input("62", 1, 8) },
    ];
    f.reply(() => replies.shift()!);
    for (let i = 0; i < 5; i++) await f.pollAfter();
    expect(f.polls[2]).not.toHaveProperty("ack");
    expect(f.polls.slice(3)).toHaveLength(3);
    expect(f.keys).toEqual([]);
    await f.advance(PANE_HEARTBEAT_MS);
    expect(f.polls.at(-1)?.ack).toEqual({ sequence: 2, token: 8 });
    expect(f.keys).toEqual([[98]]);
  } finally {
    await stop();
  }
});

test.each(["ended", "replaced"] as const)(
  "drops a drained batch when the pane %s during the poll",
  async (change) => {
    const f = rig();
    const stop = f.start();
    try {
      await flush();
      f.reply(() => {
        f.setPane(change === "ended" ? null : replacement);
        return { status: "ok", control: control(), input: input("ff") };
      });
      await f.pollAfter();
      expect(f.keys).toEqual([]);
      expect(f.reports.at(-1)).toMatchObject({
        observation: "ended",
        pane_instance: 1,
      });
      f.reply(({ pane_instance }) => ({
        status: "ok",
        control: control(pane_instance, 2, 9),
      }));
      await f.pollAfter();
      if (change === "replaced") {
        expect(f.reports.at(-1)).toMatchObject({
          observation: "started",
          pane_instance: 0,
          watch_pane_instance: replacement.watchIdentity,
        });
        expect(f.polls.at(-1)).toMatchObject({ pane_instance: 2 });
      } else {
        expect(f.reports).toHaveLength(2);
      }
    } finally {
      await stop();
    }
  },
);

test("a daemon stop discards an in-flight response and restart uses a new instance", async () => {
  const f = rig(40);
  const stop = f.start();
  await flush();
  const inFlight = Promise.withResolvers<Reply>();
  f.reply(() => inFlight.promise);
  await f.pollAfter();
  const stopping = stop();
  inFlight.resolve({
    status: "ok",
    control: control(41),
    input: input("ff", 41),
  });
  await stopping;
  expect(f.keys).toEqual([]);
  expect(f.reports.at(-1)).toMatchObject({
    pane_instance: 41,
    observation: "ended",
  });

  f.reply(() => ({ status: "ok", control: control(42, 2, 8) }));
  const stopRestarted = f.start();
  try {
    await flush();
    expect(f.polls.at(-1)).toMatchObject({ pane_instance: 42 });
    expect(f.polls.at(-1)).not.toHaveProperty("ack");
    f.reply(() => ({
      status: "ok",
      control: control(42, 2, 8),
      input: input("63", 42, 8),
    }));
    await f.pollAfter();
    expect(f.keys).toEqual([[99]]);
  } finally {
    await stopRestarted();
  }
});

test("two recorded aliases of one physical tmux pane have one report and poll", async () => {
  const f = rig();
  f.setRows([
    binding,
    { ...binding, conversation_id: "alias", tmux_session: "cc-typing:0.0" },
  ]);
  const stop = f.start();
  try {
    await flush();
    expect(f.nativeCalls).toEqual(["cc-typing", "cc-typing:0.0"]);
    expect(f.reports).toHaveLength(1);
    expect(f.polls).toHaveLength(1);
  } finally {
    await stop();
  }
});

test("the daemon starts no typing without a device credential", async () => {
  const { startDaemonTerminalTyping } =
    await import("./daemon-terminal-typing.js");
  expect(
    startDaemonTerminalTyping("not-a-deployment-url", undefined, () => {}),
  ).toBeUndefined();
});

test.each(["bindings", "start"] as const)(
  "%s retry doubles to 30 seconds and resets after success",
  async (source) => {
    const f = rig();
    let failing = true;
    const unavailable = () => {
      if (failing) throw new Error("Unavailable");
    };
    if (source === "bindings") {
      f.bindingsWith(() => {
        unavailable();
        return [binding];
      });
    } else {
      f.reportWith(({ observation }) =>
        failing && observation === "started"
          ? { status: "stale" }
          : { status: "ok", last_pane_instance: 1 },
      );
    }
    const calls = () =>
      source === "bindings"
        ? f.bindingCalls.length
        : f.reports.filter(({ observation }) => observation === "started")
            .length;
    const retryAfter = async (delay: number) => {
      const before = calls();
      await f.advance(delay - 1);
      expect(calls()).toBe(before);
      await f.advance(1);
      expect(calls()).toBe(before + 1);
    };
    const stop = f.start();
    try {
      await flush();
      expect(calls()).toBe(1);
      for (const delay of [4_000, 8_000, 16_000, 30_000, 30_000])
        await retryAfter(delay);
      expect(f.polls).toEqual([]);
      failing = false;
      await retryAfter(30_000);
      expect(f.polls).toHaveLength(1);
      failing = true;
      if (source === "start") {
        f.setPane(replacement);
        await f.advance(PANE_HEARTBEAT_MS);
        for (const delay of [4_000, 8_000]) await retryAfter(delay);
      } else {
        const before = calls();
        await f.advance(PANE_HEARTBEAT_MS * 20);
        expect(calls()).toBe(before);
      }
    } finally {
      await stop();
    }
  },
);

test("polling resumes after errors without duplicating or overtaking drained writes", async () => {
  const f = rig();
  let count = 0;
  f.reply(({ ack }) => {
    if (!ack) return { status: "ok", control: control() };
    count++;
    if (count === 2 || count === 3 || count === 5) throw new Error("Offline");
    return {
      status: "ok",
      control: control(),
      input: input(count === 1 ? "61" : count === 4 ? "62" : "63"),
    };
  });
  const stop = f.start();
  try {
    await flush();
    await f.pollAfter();
    await f.pollAfter();
    expect(f.keys).toEqual([[97]]);
    await f.advance(4_000);
    expect(count).toBe(3);
    await f.advance(7_999);
    expect(count).toBe(3);
    await f.advance(1);
    expect(f.keys).toEqual([[97], [98]]);
    await f.pollAfter();
    await f.advance(4_000);
    expect(f.keys).toEqual([[97], [98], [99]]);
  } finally {
    await stop();
  }
});

test("an absent pane stops polling until a new pane opens", async () => {
  const f = rig();
  const stop = f.start();
  try {
    await flush();
    f.setPane(null);
    await f.advance(PANE_HEARTBEAT_MS);
    expect(f.reports.map(({ observation }) => observation)).toEqual([
      "started",
      "ended",
    ]);
    const before = f.polls.length;
    for (let i = 0; i < 3; i++) await f.advance(PANE_HEARTBEAT_MS);
    expect(f.polls).toHaveLength(before);
    f.setPane(replacement);
    await f.advance(PANE_HEARTBEAT_MS);
    expect(f.polls).toHaveLength(before + 1);
    expect(f.polls.at(-1)?.pane_instance).toBe(2);
  } finally {
    await stop();
  }
});

test("discovery ignores malformed pane suffixes before reaching tmux", async () => {
  const f = rig();
  f.setRows(
    ["", "bad", ".0", "0.", "0.0:1", "%0", "@0"].map((suffix) => ({
      ...binding,
      conversation_id: suffix,
      tmux_session: `${binding.tmux_session}:${suffix}`,
    })),
  );
  const stop = f.start();
  try {
    await flush();
    expect(f.nativeCalls).toEqual([]);
    expect(f.reports).toEqual([]);
    expect(f.polls).toEqual([]);
  } finally {
    await stop();
  }
});

test("a binding the server returns for an ungranted conversation starts no loop", async () => {
  const f = rig();
  await f.grant([binding.conversation_id]);
  f.bindingsWith(() => [
    binding,
    { ...binding, conversation_id: "ungranted", tmux_session: "cc-other" },
  ]);
  const stop = f.start();
  try {
    await flush();
    expect(f.nativeCalls).toEqual([binding.tmux_session]);
    expect(f.reports).toHaveLength(1);
  } finally {
    await stop();
  }
});

test("a revoke during a bindings backoff ends the loops and starts none for the revoked session", async () => {
  const f = rig();
  const stop = f.start();
  try {
    await flush();
    expect(f.reports).toHaveLength(1);
    f.bindingsWith(() => {
      throw new Error("Unavailable");
    });
    await f.grant([binding.conversation_id, "later"]);
    expect(f.bindingCalls).toHaveLength(2);
    await f.grant([]);
    expect(f.reports.at(-1)).toMatchObject({ observation: "ended" });
    f.bindingsWith(() => [binding]);
    await f.advance(PANE_HEARTBEAT_MS * 20);
    expect(f.bindingCalls).toHaveLength(2);
    expect(
      f.reports.filter(({ observation }) => observation === "started"),
    ).toHaveLength(1);
  } finally {
    await stop();
  }
});

test("a granted session without a binding gets its loop when the binding returns", async () => {
  const f = rig();
  f.bindingsWith(() => []);
  const stop = f.start();
  try {
    await flush();
    expect(f.reports).toEqual([]);
    expect(f.bindingCalls).toHaveLength(1);
    await f.advance(PANE_HEARTBEAT_MS);
    expect(f.bindingCalls).toHaveLength(2);
    f.bindingsWith(() => [binding]);
    await f.advance(PANE_HEARTBEAT_MS * 2);
    expect(f.bindingCalls).toHaveLength(3);
    expect(f.reports).toMatchObject([{ observation: "started" }]);
    await f.advance(PANE_HEARTBEAT_MS * 20);
    expect(f.bindingCalls).toHaveLength(3);
  } finally {
    await stop();
  }
});

test("a pane that disappears asks for its binding once and retires when it is gone", async () => {
  const f = rig();
  const stop = f.start();
  try {
    await flush();
    expect(f.bindingCalls).toHaveLength(1);
    f.bindingsWith(() => []);
    f.setPane(null);
    await f.advance(PANE_HEARTBEAT_MS);
    expect(f.reports.at(-1)).toMatchObject({ observation: "ended" });
    expect(f.bindingCalls).toHaveLength(2);
    const probes = f.nativeCalls.length;
    await f.advance(PANE_HEARTBEAT_MS);
    expect(f.nativeCalls).toHaveLength(probes);
  } finally {
    await stop();
  }
});

test("a revoke that keeps another grant ends the revoked loop while bindings still fail", async () => {
  const f = rig();
  const stop = f.start();
  try {
    await flush();
    f.bindingsWith(() => {
      throw new Error("Unavailable");
    });
    await f.grant([binding.conversation_id, "later"]);
    await f.grant(["later"]);
    expect(f.reports.at(-1)).toMatchObject({ observation: "ended" });
    const polls = f.polls.length;
    await f.advance(PANE_HEARTBEAT_MS * 3);
    expect(f.polls).toHaveLength(polls);
  } finally {
    await stop();
  }
});

test("a revoke while a replaced loop ends starts no new loop for that session", async () => {
  const f = rig();
  const stop = f.start();
  try {
    await flush();
    const ending = Promise.withResolvers<{ status: "stale" }>();
    f.reportWith(((args: Report) =>
      args.observation === "ended"
        ? ending.promise
        : { status: "ok", last_pane_instance: 2 }) as never);
    f.bindingsWith(() => [{ ...binding, agent_started_at: 11 }]);
    await f.grant([binding.conversation_id, "later"]);
    expect(f.reports.at(-1)).toMatchObject({ observation: "ended" });
    await f.grant(["later"]);
    const probes = f.nativeCalls.length;
    ending.resolve({ status: "stale" });
    await flush();
    await f.advance(PANE_HEARTBEAT_MS);
    expect(f.nativeCalls).toHaveLength(probes);
    expect(
      f.reports.filter(({ observation }) => observation === "started"),
    ).toHaveLength(1);
  } finally {
    await stop();
  }
});

test("a revoke that lands as a reconcile pass finishes still stops the new loop", async () => {
  const f = rig();
  await f.grant([]);
  const stop = f.start();
  try {
    f.onNextClockRead(() => queueMicrotask(() => void f.grant([])));
    await f.grant([binding.conversation_id]);
    await f.advance(PANE_HEARTBEAT_MS * 3);
    expect(f.bindingCalls).toEqual([[binding.conversation_id]]);
    expect(f.reports).toEqual([]);
    expect(f.polls).toEqual([]);
  } finally {
    await stop();
  }
});

test("an unacknowledged stale poll asks for the binding again and retires a removed one", async () => {
  const f = rig();
  const stop = f.start();
  try {
    await flush();
    expect(f.bindingCalls).toHaveLength(1);
    f.bindingsWith(() => []);
    f.reply(() => ({ status: "stale" }));
    await f.advance(PANE_HEARTBEAT_MS);
    await f.pollAfter();
    expect(f.reports.at(-1)).toMatchObject({ observation: "ended" });
    expect(f.bindingCalls).toHaveLength(2);
    const probes = f.nativeCalls.length;
    const polls = f.polls.length;
    await f.advance(PANE_HEARTBEAT_MS * 5);
    expect(f.nativeCalls).toHaveLength(probes);
    expect(f.polls).toHaveLength(polls);
  } finally {
    await stop();
  }
});

test("a pane that vanishes before a write asks for the binding again and stops probing tmux", async () => {
  const f = rig();
  f.reply(() => ({ status: "ok", control: control(), input: input("61") }));
  const stop = f.start();
  try {
    await flush();
    expect(f.bindingCalls).toHaveLength(1);
    f.bindingsWith(() => []);
    f.setPane(null);
    await f.pollAfter();
    expect(f.keys).toEqual([]);
    expect(f.reports.at(-1)).toMatchObject({ observation: "ended" });
    expect(f.bindingCalls).toHaveLength(2);
    const probes = f.nativeCalls.length;
    await f.advance(PANE_HEARTBEAT_MS * 5);
    expect(f.nativeCalls).toHaveLength(probes);
  } finally {
    await stop();
  }
});
