import variant from "@jitl/quickjs-wasmfile-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
} from "quickjs-emscripten-core";

export type GuestRealmOptions = {
  readonly kinds: readonly string[];
  readonly methods: readonly string[];
  readonly ctxData: Readonly<Record<string, unknown>>;
  readonly clock: () => number;
  readonly cpuBudgetMs: number;
  readonly turnBudgetMs: number;
  readonly maxMemoryBytes: number;
  readonly maxStackBytes?: number;
  readonly call: (method: string, args: string) => Promise<string>;
  readonly log: (text: string) => void;
  readonly onHalt?: (kind: "timeout" | "memory") => void;
};

export type GuestOutcome =
  | { readonly type: "done"; readonly value: string }
  | { readonly type: "error"; readonly message: string }
  | { readonly type: "timeout" }
  | { readonly type: "memory" };

export type GuestLoad =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly outcome: Exclude<GuestOutcome, { type: "done" }>;
    };

export interface GuestRealm {
  load(source: string): GuestLoad;
  invoke(kind: string, name: string, payload: string): Promise<GuestOutcome>;
  dispose(): void;
}

export const GUEST_GLOBALS: readonly string[] = [
  "AggregateError",
  "Array",
  "ArrayBuffer",
  "BigInt",
  "BigInt64Array",
  "BigUint64Array",
  "Boolean",
  "DataView",
  "Date",
  "Error",
  "EvalError",
  "Float16Array",
  "Float32Array",
  "Float64Array",
  "Infinity",
  "Int16Array",
  "Int32Array",
  "Int8Array",
  "Iterator",
  "JSON",
  "Map",
  "Math",
  "NaN",
  "Number",
  "Object",
  "Promise",
  "Proxy",
  "RangeError",
  "ReferenceError",
  "Reflect",
  "RegExp",
  "Set",
  "String",
  "Symbol",
  "SyntaxError",
  "TypeError",
  "URIError",
  "Uint16Array",
  "Uint32Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "WeakMap",
  "WeakSet",
  "decodeURI",
  "decodeURIComponent",
  "encodeURI",
  "encodeURIComponent",
  "globalThis",
  "isFinite",
  "isNaN",
  "parseFloat",
  "parseInt",
  "undefined",
];

const PRELUDE = String.raw`(function (config) {
  "use strict";
  const g = globalThis;
  const hostCall = g.__call;
  const hostLog = g.__log;
  const hostDone = g.__done;
  const hostNow = g.__now;
  const evaluate = g.eval;
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const freeze = Object.freeze;
  const create = Object.create;
  const defineProperty = Object.defineProperty;
  const getOwnNames = Object.getOwnPropertyNames;
  const getOwnDescriptor = Object.getOwnPropertyDescriptor;
  const getProto = Object.getPrototypeOf;
  const apply = Reflect.apply;
  const hasOwnProperty = Object.prototype.hasOwnProperty;
  const hasOwn = (object, key) => apply(hasOwnProperty, object, [key]);
  const PromiseCtor = Promise;
  const promiseResolve = Promise.resolve;
  const promiseThen = Promise.prototype.then;
  const then = (promise, onFulfilled, onRejected) => apply(promiseThen, promise, [onFulfilled, onRejected]);
  const ErrorCtor = Error;
  const TypeErrorCtor = TypeError;
  const InternalErrorCtor = g.InternalError;
  const RealDate = Date;
  const fixedNow = () => hostNow();
  function FixedDate(...args) {
    if (!new.target) return new RealDate(hostNow()).toString();
    return args.length ? new RealDate(...args) : new RealDate(hostNow());
  }
  FixedDate.now = fixedNow;
  FixedDate.parse = RealDate.parse;
  FixedDate.UTC = RealDate.UTC;
  FixedDate.prototype = RealDate.prototype;
  defineProperty(RealDate, "now", { value: fixedNow, writable: false, configurable: false });
  defineProperty(RealDate.prototype, "constructor", { value: FixedDate, writable: false, configurable: false });
  g.Date = FixedDate;
  const refuse = function () { throw new TypeErrorCtor("Code generation is not allowed"); };
  for (const fn of [function () {}, async function () {}, function* () {}, async function* () {}]) {
    defineProperty(getProto(fn), "constructor", { value: refuse, writable: false, configurable: false });
  }
  const allowed = create(null);
  for (const name of config.globals) allowed[name] = true;
  for (const name of getOwnNames(g)) {
    if (allowed[name]) continue;
    try { delete g[name]; } catch {}
  }
  const describeValue = (error) => {
    if (InternalErrorCtor && error instanceof InternalErrorCtor && error.message === "out of memory") return { memory: true };
    if (typeof error === "string") return { message: error };
    if (error !== null && typeof error === "object") {
      const own = getOwnDescriptor(error, "message");
      if (own && typeof own.value === "string") return { message: own.value };
    }
    return { message: "Extension threw a non-Error value" };
  };
  const describe = (error) => {
    try { return describeValue(error); } catch { return { message: "Extension threw a hostile value" }; }
  };
  const finish = (id, error) => {
    const described = describe(error);
    hostDone(id, described.memory ? "memory" : "error", described.memory ? "" : described.message);
  };
  const call = (method, args) =>
    new PromiseCtor((resolve, reject) => {
      let text;
      try { text = stringify(args); } catch { reject(new TypeErrorCtor("Capability arguments must be JSON")); return; }
      then(
        hostCall(method, text),
        (body) => resolve(body === "" ? undefined : parse(body)),
        (message) => reject(new ErrorCtor(message)),
      );
    });
  const ctx = create(null);
  for (const key of getOwnNames(config.ctxData)) ctx[key] = freeze(config.ctxData[key]);
  ctx.log = (...parts) => { hostLog(parts.map((part) => typeof part === "string" ? part : stringify(part)).join(" ")); };
  for (const method of config.methods) {
    const path = method.split(".");
    let target = ctx;
    for (let i = 0; i < path.length - 1; i++) {
      if (!hasOwn(target, path[i])) target[path[i]] = create(null);
      target = target[path[i]];
    }
    target[path[path.length - 1]] = (...args) => call(method, args);
  }
  const freezeDeep = (object) => { for (const key of getOwnNames(object)) { const value = object[key]; if (value && typeof value === "object") freezeDeep(value); } return freeze(object); };
  freezeDeep(ctx);
  const handlers = create(null);
  for (const kind of config.kinds) handlers[kind] = create(null);
  const register = (kind, name, fn) => {
    if (typeof kind !== "string" || !hasOwn(handlers, kind)) throw new TypeErrorCtor("Unknown entry kind");
    if (typeof fn !== "function") throw new TypeErrorCtor("Handler must be a function");
    handlers[kind][String(name)] = fn;
  };
  const extension = freeze({
    on: (kind, name, fn) => register(kind, name, fn),
    action: (name, fn) => register("action", name, fn),
    handle: (name, fn) => register("call", name, fn),
  });
  return freeze({
    load(source) {
      g.extension = extension;
      try {
        (0, evaluate)(source);
        return "";
      } catch (error) {
        const described = describe(error);
        return described.memory ? "memory" : "error:" + described.message;
      } finally {
        delete g.extension;
      }
    },
    invoke(kind, name, payload, id) {
      const table = hasOwn(handlers, kind) ? handlers[kind] : undefined;
      const fn = table && hasOwn(table, name) ? table[name] : undefined;
      if (typeof fn !== "function") { hostDone(id, "error", "No " + kind + " handler named " + name); return; }
      let result;
      try { result = fn(ctx, parse(payload)); } catch (error) { finish(id, error); return; }
      then(
        apply(promiseResolve, PromiseCtor, [result]),
        (value) => {
          let text;
          try { text = value === undefined ? "" : stringify(value); } catch { hostDone(id, "error", "Handler result must be JSON"); return; }
          hostDone(id, "ok", typeof text === "string" ? text : "");
        },
        (error) => finish(id, error),
      );
    },
  });
})`;

let modulePromise: Promise<QuickJSWASMModule> | undefined;

export function loadGuestModule(): Promise<QuickJSWASMModule> {
  modulePromise ??= newQuickJSWASMModuleFromVariant(variant);
  return modulePromise;
}

function readString(
  vm: QuickJSContext,
  handle: QuickJSHandle | undefined,
): string | undefined {
  if (!handle || vm.typeof(handle) !== "string") return undefined;
  return vm.getString(handle);
}

export async function createGuestRealm(
  options: GuestRealmOptions,
): Promise<GuestRealm> {
  const module = await loadGuestModule();
  const runtime: QuickJSRuntime = module.newRuntime();
  runtime.setMemoryLimit(options.maxMemoryBytes);
  runtime.setMaxStackSize(options.maxStackBytes ?? 512 * 1024);
  const vm = runtime.newContext();
  const methods = new Set(options.methods);
  const pending = new Map<number, (outcome: GuestOutcome) => void>();
  let nextId = 1;
  let spent = 0;
  let turnStart: number | undefined;
  let interrupted = false;
  let disposed = false;

  runtime.setInterruptHandler(() => {
    if (interrupted) return true;
    if (turnStart === undefined) return false;
    const turn = performance.now() - turnStart;
    if (turn > options.turnBudgetMs || spent + turn > options.cpuBudgetMs) {
      interrupted = true;
      return true;
    }
    return false;
  });

  const deferreds = new Set<QuickJSDeferredPromise>();
  let exhausted = false;

  const settleAll = (outcome: GuestOutcome) => {
    for (const [id, resolve] of pending) {
      pending.delete(id);
      resolve(outcome);
    }
  };

  const markInterrupted = () => {
    settleAll({ type: "timeout" });
    options.onHalt?.("timeout");
  };

  const turn = <T>(body: () => T): T => {
    const outer = turnStart === undefined;
    if (outer) turnStart = performance.now();
    try {
      return body();
    } finally {
      if (outer) {
        spent += performance.now() - turnStart!;
        turnStart = undefined;
      }
    }
  };

  const halted = () => disposed || interrupted || exhausted;

  const markExhausted = () => {
    exhausted = true;
    settleAll({ type: "memory" });
    options.onHalt?.("memory");
  };

  const guestString = (text: string): QuickJSHandle | undefined => {
    const handle = vm.newString(text);
    if (vm.typeof(handle) === "string") return handle;
    handle.dispose();
    markExhausted();
    return undefined;
  };

  const pump = () => {
    if (halted()) return;
    const result = turn(() => runtime.executePendingJobs());
    if (result.error) result.error.dispose();
    if (interrupted) markInterrupted();
  };

  const install = (name: string, handle: QuickJSHandle) => {
    vm.setProp(vm.global, name, handle);
    handle.dispose();
  };

  install(
    "__call",
    vm.newFunction("call", (methodHandle, argsHandle) => {
      const method = readString(vm, methodHandle);
      const args = readString(vm, argsHandle);
      const deferred = vm.newPromise();
      deferreds.add(deferred);
      const settle = (ok: boolean, text: string) => {
        if (halted() || !deferred.alive) return;
        const handle = guestString(text);
        if (handle) {
          if (ok) deferred.resolve(handle);
          else deferred.reject(handle);
          handle.dispose();
        }
        deferreds.delete(deferred);
        deferred.dispose();
        pump();
      };
      if (method === undefined || args === undefined || !methods.has(method)) {
        queueMicrotask(() => settle(false, "Unknown capability call"));
        return deferred.handle;
      }
      options.call(method, args).then(
        (body) => settle(true, body),
        (error: unknown) =>
          settle(
            false,
            error instanceof Error ? error.message : "Capability call failed",
          ),
      );
      return deferred.handle;
    }),
  );
  install(
    "__log",
    vm.newFunction("log", (textHandle) => {
      const text = readString(vm, textHandle);
      if (text !== undefined) options.log(text);
    }),
  );
  install(
    "__done",
    vm.newFunction("done", (idHandle, kindHandle, textHandle) => {
      if (halted()) return;
      if (!idHandle || vm.typeof(idHandle) !== "number") return;
      const id = vm.getNumber(idHandle);
      const kind = readString(vm, kindHandle);
      const text = readString(vm, textHandle) ?? "";
      const resolve = pending.get(id);
      if (!resolve) return;
      pending.delete(id);
      if (kind === "ok") resolve({ type: "done", value: text });
      else if (kind === "memory") resolve({ type: "memory" });
      else resolve({ type: "error", message: text });
    }),
  );
  install(
    "__now",
    vm.newFunction("now", () => vm.newNumber(options.clock())),
  );

  const config = JSON.stringify({
    globals: GUEST_GLOBALS,
    kinds: options.kinds,
    methods: options.methods,
    ctxData: options.ctxData,
  });
  const preludeResult = turn(() =>
    vm.evalCode(`${PRELUDE}(${config})`, "prelude.js"),
  );
  if (preludeResult.error) {
    preludeResult.error.dispose();
    vm.dispose();
    runtime.dispose();
    throw new Error("Guest realm failed to start");
  }
  const api = preludeResult.value;
  const loadFn = vm.getProp(api, "load");
  const invokeFn = vm.getProp(api, "invoke");

  const failure = (): Exclude<GuestOutcome, { type: "done" }> =>
    interrupted
      ? { type: "timeout" }
      : exhausted
        ? { type: "memory" }
        : { type: "error", message: "Guest call failed" };

  return {
    load(source) {
      if (halted()) return { ok: false, outcome: failure() };
      const sourceHandle = guestString(source);
      if (!sourceHandle) return { ok: false, outcome: failure() };
      const result = turn(() => vm.callFunction(loadFn, api, sourceHandle));
      sourceHandle.dispose();
      if (result.error) {
        result.error.dispose();
        if (interrupted) markInterrupted();
        return { ok: false, outcome: failure() };
      }
      const text = readString(vm, result.value) ?? "error:Load failed";
      result.value.dispose();
      pump();
      if (interrupted) return { ok: false, outcome: { type: "timeout" } };
      if (text === "") return { ok: true };
      if (text === "memory") return { ok: false, outcome: { type: "memory" } };
      return {
        ok: false,
        outcome: {
          type: "error",
          message: `Extension failed to load: ${text.slice("error:".length)}`,
        },
      };
    },
    invoke(kind, name, payload) {
      if (halted()) return Promise.resolve(failure());
      const strings = [kind, name, payload].map(guestString);
      if (strings.some((handle) => handle === undefined)) {
        for (const handle of strings) handle?.dispose();
        return Promise.resolve(failure());
      }
      const id = nextId++;
      const outcome = new Promise<GuestOutcome>((resolve) =>
        pending.set(id, resolve),
      );
      const args = [...(strings as QuickJSHandle[]), vm.newNumber(id)];
      const result = turn(() => vm.callFunction(invokeFn, api, ...args));
      for (const handle of args) handle.dispose();
      if (result.error) {
        result.error.dispose();
        if (interrupted) markInterrupted();
        else pending.get(id)?.({ type: "error", message: "Guest call failed" });
        pending.delete(id);
        return outcome;
      }
      result.value.dispose();
      pump();
      return outcome;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      settleAll({ type: "error", message: "Guest realm closed" });
      loadFn.dispose();
      invokeFn.dispose();
      api.dispose();
      for (const deferred of deferreds) deferred.dispose();
      deferreds.clear();
      vm.dispose();
      runtime.dispose();
    },
  };
}
