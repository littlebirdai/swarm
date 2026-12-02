export type LocalCaller = {
  id: string;
  name?: string;
  email?: string;
  is_author: boolean;
};

type LocalHook = ($: LocalApi, e: any) => unknown;
type Registration = {
  event: string;
  matcher?: Record<string, unknown>;
  hook: LocalHook;
};
export type LocalOn = (
  event: string,
  matcherOrHook: Record<string, unknown> | LocalHook,
  hook?: LocalHook,
) => void;
export type LocalRegister = (on: LocalOn) => void | Promise<void>;

export type RunResult = { code: number; stdout: string; stderr: string };

export interface LocalApi {
  publish(key: string, value: unknown): void;
  objects: {
    create(obj: {
      prefix: string;
      title: string;
      status?: string;
      fields?: Record<string, unknown>;
      body?: string;
    }): Promise<{ short_id: string }>;
    update(
      shortId: string,
      patch: {
        title?: string;
        status?: string;
        fields?: Record<string, unknown>;
        body?: string;
      },
    ): Promise<void>;
  };
  cast(
    argv: string[],
    opts?: { cwd?: string; timeoutMs?: number },
  ): Promise<RunResult>;
  sh(
    command: string,
    opts?: { cwd?: string; timeoutMs?: number },
  ): Promise<RunResult>;
  every(ms: number, fn: () => unknown): () => void;
  after(ms: number, fn: () => unknown): () => void;
  readonly device: string;
  readonly manifest: any;
}

export type LocalGuestContext = {
  log(...parts: unknown[]): void;
  codecast: { call(method: string, args: unknown): Promise<any> };
};

export type LocalInit = {
  name: string;
  manifest: unknown;
  deviceName: string;
};

export type LocalHalfHandlers = {
  init(ctx: LocalGuestContext, init: LocalInit): Promise<unknown>;
  call(
    ctx: LocalGuestContext,
    call: { method: string; args: unknown; caller?: LocalCaller },
  ): Promise<unknown>;
  event(
    ctx: LocalGuestContext,
    event: { event: string; payload: Record<string, unknown> },
  ): Promise<unknown>;
  tick(ctx: LocalGuestContext): Promise<unknown>;
};

type Timer = {
  id: number;
  due: number;
  every?: number;
  fn: () => unknown;
};

const MIN_EVERY_MS = 1000;

function errorText(err: unknown): string {
  if (err instanceof Error)
    return err.stack
      ? `${err.message}\n${err.stack.split("\n").slice(0, 5).join("\n")}`
      : err.message;
  return String(err);
}

export function createLocalHalf(
  register: LocalRegister | undefined,
): LocalHalfHandlers {
  const hooks: Registration[] = [];
  const timers: Timer[] = [];
  const pendingPublish = new Map<string, unknown>();
  let init: LocalInit | null = null;
  let guest: LocalGuestContext | null = null;
  let nextTimer = 1;
  let ticking = false;

  const log = (text: string) => guest?.log(`[local] ${text}`.slice(0, 4000));
  const codecast = (method: string, args: unknown) => {
    if (!guest) throw new Error("the local half has not started");
    return guest.codecast.call(method, args);
  };
  const addTimer = (ms: number, fn: () => unknown, every: boolean) => {
    const id = nextTimer++;
    const interval = every ? Math.max(ms, MIN_EVERY_MS) : Math.max(ms, 0);
    timers.push({
      id,
      due: Date.now() + interval,
      ...(every ? { every: interval } : {}),
      fn,
    });
    return () => {
      const at = timers.findIndex((t) => t.id === id);
      if (at >= 0) timers.splice(at, 1);
    };
  };

  const $: LocalApi = {
    publish(key, value) {
      pendingPublish.set(key, value);
    },
    objects: {
      create: (obj) => codecast("objects.create", obj),
      update: async (shortId, patch) => {
        await codecast("objects.update", { short_id: shortId, ...patch });
      },
    },
    cast: (argv, opts) => codecast("cast", { argv, ...opts }),
    sh: (command, opts) => codecast("sh", { command, ...opts }),
    every: (ms, fn) => addTimer(ms, fn, true),
    after: (ms, fn) => addTimer(ms, fn, false),
    get device() {
      return init?.deviceName ?? "";
    },
    get manifest() {
      return init?.manifest;
    },
  };

  const matching = (event: string, payload: Record<string, unknown>) =>
    hooks.filter(
      (h) =>
        h.event === event &&
        (!h.matcher ||
          Object.entries(h.matcher).every(([k, v]) => payload?.[k] === v)),
    );

  const flushPublish = async () => {
    const batch = [...pendingPublish.entries()];
    pendingPublish.clear();
    for (const [key, value] of batch)
      await codecast("publish", { key, value }).catch((err: unknown) =>
        log(`publish ${key}: ${errorText(err)}`),
      );
  };

  return {
    async init(ctx, next) {
      guest = ctx;
      init = next;
      if (typeof register !== "function")
        throw new Error("the local module must export register(on)");
      await register((event, matcherOrHook, hook) => {
        if (typeof matcherOrHook === "function")
          hooks.push({ event, hook: matcherOrHook as LocalHook });
        else if (typeof hook === "function")
          hooks.push({ event, matcher: matcherOrHook, hook });
      });
      for (const h of hooks.filter((h) => h.event === "local.start"))
        await h.hook($, { device: next.deviceName });
      return {
        hooks: hooks.map(({ event, matcher }) => ({
          event,
          ...(matcher ? { matcher } : {}),
        })),
      };
    },
    async call(ctx, msg) {
      guest = ctx;
      const hook = hooks.find(
        (h) =>
          h.event === "local.call" &&
          (!h.matcher || h.matcher.method === msg.method),
      );
      if (!hook)
        throw new Error(`the local half answers no call "${msg.method}"`);
      const result = await hook.hook(
        $,
        Object.freeze({
          method: msg.method,
          args: msg.args,
          caller: msg.caller ? Object.freeze({ ...msg.caller }) : undefined,
        }),
      );
      return result === undefined ? null : result;
    },
    async event(ctx, msg) {
      guest = ctx;
      let ran = 0;
      for (const h of matching(msg.event, msg.payload)) {
        ran++;
        try {
          await h.hook($, Object.freeze({ ...msg.payload }));
        } catch (err) {
          log(`${msg.event}: ${errorText(err)}`);
        }
      }
      return { ran };
    },
    async tick(ctx) {
      guest = ctx;
      if (ticking) return { busy: true };
      ticking = true;
      try {
        const now = Date.now();
        for (const timer of timers.filter((t) => t.due <= now)) {
          if (timer.every) timer.due = now + timer.every;
          else timers.splice(timers.indexOf(timer), 1);
          try {
            await timer.fn();
          } catch (err) {
            log(`timer: ${errorText(err)}`);
          }
        }
        await flushPublish();
        return { timers: timers.length };
      } finally {
        ticking = false;
      }
    },
  };
}

type GuestExtension = {
  handle(
    name: string,
    fn: (ctx: LocalGuestContext, payload: any) => unknown,
  ): void;
};

export function start(register: LocalRegister | undefined): void {
  const extension = (globalThis as { extension?: GuestExtension }).extension;
  if (!extension) throw new Error("the local half runs only in the sandbox");
  const half = createLocalHalf(register);
  let guest: LocalGuestContext | null = null;
  const consoleLine =
    (level: string) =>
    (...parts: unknown[]) =>
      guest?.log(
        `[local] ${level === "log" ? "" : `${level}: `}${parts
          .map((p) => (typeof p === "string" ? p : JSON.stringify(p)))
          .join(" ")}`.slice(0, 4000),
      );
  (globalThis as { console?: unknown }).console = {
    log: consoleLine("log"),
    info: consoleLine("log"),
    warn: consoleLine("warn"),
    error: consoleLine("error"),
  };
  const bind =
    <P>(fn: (ctx: LocalGuestContext, payload: P) => Promise<unknown>) =>
    (ctx: LocalGuestContext, payload: P) => {
      guest = ctx;
      return fn(ctx, payload);
    };
  extension.handle("init", bind(half.init));
  extension.handle("call", bind(half.call));
  extension.handle("event", bind(half.event));
  extension.handle("tick", bind(half.tick));
}
