import { createContext, runInContext } from "node:vm";
import {
  encodeLine,
  lineReader,
  type HostChildMessage,
  type HostChildStart,
  type HostParentMessage,
} from "./host-protocol";

const PRELUDE = String.raw`(function (bridge, log) {
  "use strict";
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const PromiseCtor = Promise;
  const ErrorCtor = Error;
  const freeze = Object.freeze;
  for (const name of ["WebAssembly", "SharedArrayBuffer", "Atomics", "eval"]) {
    try { delete globalThis[name]; } catch {}
  }
  const call = (method, params) =>
    new PromiseCtor((resolve, reject) => {
      let text;
      try { text = stringify({ method, params }); } catch { reject(new TypeError("Capability arguments must be JSON")); return; }
      bridge(text, function (ok, body) {
        if (!ok) reject(new ErrorCtor(String(body)));
        else resolve(body === "" ? undefined : parse(body));
      });
    });
  const handlers = {};
  globalThis.extension = freeze({
    handle(name, fn) {
      if (typeof fn !== "function") throw new TypeError("Handler must be a function");
      handlers[String(name)] = fn;
    },
  });
  const ctx = freeze({
    log: (...parts) => log(parts.map((part) => typeof part === "string" ? part : stringify(part)).join(" ")),
    fs: freeze({
      read: (path) => call("fs.read", { path: String(path) }),
      write: (path, text) => call("fs.write", { path: String(path), text: String(text) }),
      list: (path) => call("fs.list", { path: String(path) }),
    }),
    exec: (command, args) => call("exec", { command, args: args === undefined ? [] : args }),
    net: freeze({ fetch: (url, init) => call("net.fetch", { ...(init || {}), url: String(url) }) }),
    provider: freeze({ run: (agent, input) => call("provider.run", { agent, input: input === undefined ? null : input }) }),
  });
  return freeze({
    seal() { delete globalThis.extension; },
    invoke(name, payloadText, done) {
      const fn = Object.prototype.hasOwnProperty.call(handlers, name) ? handlers[name] : undefined;
      if (typeof fn !== "function") { done(false, "No handler named " + name); return; }
      let result;
      try { result = fn(ctx, parse(payloadText)); } catch (error) { done(false, String(error && error.message || error)); return; }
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

type ChildApi = {
  seal(): void;
  invoke(
    name: string,
    payload: string,
    done: (ok: boolean, text: string) => void,
  ): void;
};

function send(message: HostChildMessage): void {
  process.stdout.write(encodeLine(message));
}

const pending = new Map<number, (ok: boolean, body: string) => void>();
let nextCall = 1;
let api: ChildApi | undefined;

function start(message: HostChildStart): void {
  const context = createContext(Object.create(null), {
    codeGeneration: { strings: true, wasm: false },
  });
  const bridge = (
    text: string,
    settle: (ok: boolean, body: string) => void,
  ) => {
    const id = nextCall++;
    pending.set(id, settle);
    send({ t: "call", id, body: String(text) });
  };
  const log = (text: string) => send({ t: "log", text: String(text) });
  const loaded = runInContext(PRELUDE, context, { timeout: 1_000 })(
    bridge,
    log,
  ) as ChildApi;
  runInContext(message.source, context, {
    timeout: Math.max(1, message.loadTimeoutMs),
    filename: "extension-host.js",
  });
  loaded.seal();
  api = loaded;
  const beat = () => send({ t: "heartbeat", rss: process.memoryUsage().rss });
  setInterval(beat, Math.max(10, message.heartbeatIntervalMs));
  beat();
  send({ t: "ready" });
}

const read = lineReader((line) => {
  const message = JSON.parse(line) as HostParentMessage;
  switch (message.t) {
    case "start":
      if (!api) start(message);
      return;
    case "invoke":
      if (!api) {
        send({
          t: "result",
          id: message.id,
          ok: false,
          body: "Extension is not loaded",
        });
        return;
      }
      api.invoke(message.name, message.payload, (ok, body) =>
        send({ t: "result", id: message.id, ok, body: String(body) }),
      );
      return;
    case "reply": {
      const settle = pending.get(message.id);
      if (!settle) return;
      pending.delete(message.id);
      settle(message.ok, message.body);
      return;
    }
  }
});

for await (const chunk of Bun.stdin.stream()) read(chunk);
