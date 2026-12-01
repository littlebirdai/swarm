import { createContext, runInContext } from "node:vm";
import {
  encodeLine,
  lineReader,
  type ChildMessage,
  type ChildStartMessage,
  type ParentReply,
} from "./protocol";

const PRELUDE = String.raw`(function (bridge, log, now) {
  "use strict";
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const PromiseCtor = Promise;
  const ErrorCtor = Error;
  const freeze = Object.freeze;
  const RealDate = Date;
  const fixedNow = () => now;
  function FixedDate(...args) {
    if (!new.target) return new RealDate(now).toString();
    return args.length ? new RealDate(...args) : new RealDate(now);
  }
  FixedDate.now = fixedNow;
  FixedDate.parse = RealDate.parse;
  FixedDate.UTC = RealDate.UTC;
  FixedDate.prototype = RealDate.prototype;
  RealDate.now = fixedNow;
  Object.defineProperty(RealDate.prototype, "constructor", { value: FixedDate });
  globalThis.Date = FixedDate;
  for (const name of ["Intl", "WebAssembly", "SharedArrayBuffer", "Atomics", "eval"]) {
    try { delete globalThis[name]; } catch {}
  }
  const call = (method, params) =>
    new PromiseCtor((resolve, reject) => {
      let text;
      try {
        text = stringify({ method, params: params === undefined ? null : params });
      } catch {
        reject(new TypeError("Capability arguments must be JSON"));
        return;
      }
      bridge(text, function (ok, body) {
        if (!ok) reject(new ErrorCtor(String(body)));
        else resolve(body === "" ? undefined : parse(body));
      });
    });
  const handlers = { event: {}, schedule: {}, webhook: {}, action: {} };
  const register = (kind, name, fn) => {
    if (!Object.prototype.hasOwnProperty.call(handlers, kind)) throw new TypeError("Unknown entry kind " + String(kind));
    if (typeof fn !== "function") throw new TypeError("Handler must be a function");
    handlers[kind][String(name)] = fn;
  };
  globalThis.extension = freeze({
    on: (kind, name, fn) => register(kind, name, fn),
    action: (name, fn) => register("action", name, fn),
  });
  const write = (text) => log(String(text));
  return freeze({
    seal() { delete globalThis.extension; },
    invoke(kind, name, payloadText, done) {
      const fn = handlers[kind] && handlers[kind][name];
      if (typeof fn !== "function") { done(false, "No " + kind + " handler named " + name); return; }
      const ctx = freeze({
        now,
        entry: freeze({ kind, name }),
        log: (...parts) => write(parts.map((part) => typeof part === "string" ? part : stringify(part)).join(" ")),
        read: (collection, query) => call("read", { collection, query }),
        write: (collection, doc) => call("write", { collection, doc }),
        net: freeze({ fetch: (url, init) => call("net.fetch", { ...(init || {}), url: String(url) }) }),
        sessions: freeze({
          send: (params) => call("sessions.send", params),
          start: (params) => call("sessions.start", params),
        }),
      });
      let result;
      try {
        result = fn(ctx, parse(payloadText));
      } catch (error) {
        done(false, String(error && error.message || error));
        return;
      }
      PromiseCtor.resolve(result).then(
        (value) => {
          let text;
          try { text = value === undefined ? "" : stringify(value); } catch { done(false, "Handler result must be JSON"); return; }
          done(true, text === undefined ? "" : text);
        },
        (error) => done(false, String(error && error.message || error)),
      );
    },
  });
})`;

function send(message: ChildMessage): void {
  process.stdout.write(encodeLine(message));
}

const pending = new Map<number, (ok: boolean, body: string) => void>();
let nextId = 1;
let started = false;

function memoryWatch(maxMemoryBytes: number) {
  const baseline = process.memoryUsage().rss;
  let reported = false;
  const check = () => {
    if (reported) return;
    const grown = process.memoryUsage().rss - baseline;
    if (grown > maxMemoryBytes) {
      reported = true;
      send({ t: "memory", bytes: grown });
    }
  };
  setInterval(check, 5);
  return check;
}

function start(message: ChildStartMessage): void {
  const context = createContext(Object.create(null), {
    codeGeneration: { strings: true, wasm: false },
  });
  const check = memoryWatch(message.maxMemoryBytes);
  const bridge = (
    text: string,
    settle: (ok: boolean, body: string) => void,
  ) => {
    check();
    const id = nextId++;
    pending.set(id, settle);
    send({ t: "call", id, body: String(text) });
  };
  const log = (text: string) => {
    check();
    send({ t: "log", text: String(text) });
  };
  const api = runInContext(PRELUDE, context, { timeout: 1_000 })(
    bridge,
    log,
    message.now,
  ) as {
    seal(): void;
    invoke(
      kind: string,
      name: string,
      payload: string,
      done: (ok: boolean, text: string) => void,
    ): void;
  };
  try {
    runInContext(message.source, context, {
      timeout: Math.max(1, message.cpuTimeoutMs),
      filename: "extension.js",
    });
  } catch (error) {
    send({ t: "error", message: `Extension failed to load: ${String(error)}` });
    return;
  }
  api.seal();
  send({ t: "entered" });
  api.invoke(message.kind, message.name, message.payload, (ok, text) => {
    check();
    send(
      ok
        ? { t: "done", value: String(text) }
        : { t: "error", message: String(text) },
    );
  });
}

const read = lineReader((line) => {
  const message = JSON.parse(line) as ChildStartMessage | ParentReply;
  if (message.t === "start") {
    if (started) return;
    started = true;
    start(message);
    return;
  }
  const settle = pending.get(message.id);
  if (!settle) return;
  pending.delete(message.id);
  settle(message.ok, message.body);
});

for await (const chunk of Bun.stdin.stream()) read(chunk);
