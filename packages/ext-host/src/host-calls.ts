import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  guardedFetch,
  setHeader,
  systemLookup,
  validHeaderName,
  validHeaderValue,
  type GuardedFetch,
  type HostLookup,
} from "@codecast/ext-runner/isolation";
import {
  checkExec,
  checkFs,
  checkHostNet,
  checkProvider,
  unrestrictedHonored,
  type HostGrant,
} from "./host-capabilities";

export type HostLimits = {
  readonly maxMemoryBytes: number;
  readonly maxGuestMemoryBytes: number;
  readonly maxMessageBytes: number;
  readonly maxReadBytes: number;
  readonly maxConcurrentCalls: number;
  readonly invokeTimeoutMs: number;
  readonly turnTimeoutMs: number;
  readonly heartbeatIntervalMs: number;
  readonly heartbeatTimeoutMs: number;
  readonly stopGraceMs: number;
};

export const DEFAULT_HOST_LIMITS: HostLimits = {
  maxMemoryBytes: 256 * 1024 * 1024,
  maxGuestMemoryBytes: 64 * 1024 * 1024,
  maxMessageBytes: 4 * 1024 * 1024,
  maxReadBytes: 1024 * 1024,
  maxConcurrentCalls: 16,
  invokeTimeoutMs: 30_000,
  turnTimeoutMs: 1_000,
  heartbeatIntervalMs: 1_000,
  heartbeatTimeoutMs: 5_000,
  stopGraceMs: 2_000,
};

export type HostFetch = GuardedFetch;

export type HostCodecastCall = {
  readonly extensionId: string;
  readonly grant: HostGrant;
  readonly machineId: string;
  readonly method: string;
  readonly args: unknown;
};

export type HostAdapters = {
  readonly fetch?: HostFetch;
  readonly lookup?: HostLookup;
  readonly provider?: (
    agent: string,
    input: unknown,
    signal: AbortSignal,
  ) => Promise<unknown>;
  readonly codecast?: (
    call: HostCodecastCall,
    signal: AbortSignal,
  ) => Promise<unknown>;
};

export type HostCallContext = {
  readonly extensionId: string;
  readonly grant: HostGrant;
  readonly machineId: string;
  readonly env: Record<string, string>;
  readonly limits: HostLimits;
  readonly adapters: HostAdapters;
};

const EXEC_OUTPUT_LIMIT = 1024 * 1024;

export async function readCapped(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    if (text.length < limit) text += decoder.decode(chunk, { stream: true });
  }
  return text.slice(0, limit);
}

function readFileCapped(path: string, maxBytes: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Not a regular file");
    if (stat.size > maxBytes)
      throw new Error(`File is larger than ${maxBytes} bytes`);
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = readSync(fd, buffer, offset, stat.size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

const asText = (value: unknown) =>
  typeof value === "string" ? value : String(value);

async function exec(
  context: HostCallContext,
  argv: readonly string[],
  signal: AbortSignal,
): Promise<string> {
  const child = Bun.spawn([...argv], {
    env: context.env,
    cwd: tmpdir(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const kill = () => child.kill("SIGKILL");
  if (signal.aborted) kill();
  signal.addEventListener("abort", kill, { once: true });
  const timer = setTimeout(kill, context.limits.invokeTimeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      readCapped(child.stdout as ReadableStream<Uint8Array>, EXEC_OUTPUT_LIMIT),
      readCapped(child.stderr as ReadableStream<Uint8Array>, EXEC_OUTPUT_LIMIT),
      child.exited,
    ]);
    if (signal.aborted) throw new Error("Cancelled");
    return JSON.stringify({ code, stdout, stderr });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", kill);
  }
}

export async function serveHostCall(
  context: HostCallContext,
  method: string,
  argsText: string,
  signal: AbortSignal,
): Promise<string> {
  const { grant, machineId, limits, adapters } = context;
  const args = JSON.parse(argsText) as unknown;
  if (!Array.isArray(args)) throw new Error("Malformed capability call");
  const json = (value: unknown) =>
    value === undefined ? "" : JSON.stringify(value);
  const deny = (check: { capability: string; reason: string }): never => {
    throw new Error(
      check.reason.startsWith("Missing capability")
        ? check.reason
        : `Denied ${check.capability}: ${check.reason}`,
    );
  };
  switch (method) {
    case "fs.read": {
      const check = checkFs(grant, machineId, asText(args[0]));
      if (!check.ok) return deny(check);
      return json(readFileCapped(check.path, limits.maxReadBytes));
    }
    case "fs.list": {
      const check = checkFs(grant, machineId, asText(args[0]));
      if (!check.ok) return deny(check);
      return json(readdirSync(check.path).sort());
    }
    case "fs.write": {
      const check = checkFs(grant, machineId, asText(args[0]));
      if (!check.ok) return deny(check);
      const fd = openSync(
        check.path,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_TRUNC |
          constants.O_NOFOLLOW,
        0o600,
      );
      try {
        writeSync(fd, asText(args[1]));
      } finally {
        closeSync(fd);
      }
      return "";
    }
    case "exec": {
      const check = checkExec(grant, machineId, args[0], args[1] ?? []);
      if (!check.ok) return deny(check);
      return exec(context, check.argv, signal);
    }
    case "net.fetch": {
      const check = checkHostNet(grant, machineId, asText(args[0]));
      if (!check.ok) return deny(check);
      const init = (
        args[1] && typeof args[1] === "object" ? args[1] : {}
      ) as Record<string, unknown>;
      const headers: Record<string, string> = {};
      if (init.headers && typeof init.headers === "object") {
        for (const [key, value] of Object.entries(init.headers)) {
          const headerValue = asText(value);
          if (!validHeaderName(key) || !validHeaderValue(headerValue))
            throw new Error(`Invalid header ${JSON.stringify(key)}`);
          setHeader(headers, key, headerValue);
        }
      }
      const response = await guardedFetch({
        url: check.url,
        init: {
          method: typeof init.method === "string" ? init.method : "GET",
          headers,
          body: typeof init.body === "string" ? init.body : undefined,
          redirect: "manual",
          signal,
        },
        fetch: adapters.fetch ?? fetch,
        lookup: adapters.lookup ?? systemLookup,
        maxBodyBytes: limits.maxMessageBytes / 2,
        allowInternal: unrestrictedHonored(grant, machineId),
      });
      return json({ status: response.status, body: response.body });
    }
    case "provider.run": {
      const check = checkProvider(grant, machineId, args[0]);
      if (!check.ok) return deny(check);
      if (!adapters.provider)
        throw new Error("No provider adapter on this machine");
      return json(
        await adapters.provider(check.agent, args[1] ?? null, signal),
      );
    }
    case "codecast.call": {
      if (!adapters.codecast)
        throw new Error("No codecast adapter on this machine");
      if (typeof args[0] !== "string" || !args[0])
        throw new Error("Malformed codecast call");
      return json(
        await adapters.codecast(
          {
            extensionId: context.extensionId,
            grant,
            machineId,
            method: args[0],
            args: args[1] ?? null,
          },
          signal,
        ),
      );
    }
    default:
      throw new Error("Unknown capability call");
  }
}
