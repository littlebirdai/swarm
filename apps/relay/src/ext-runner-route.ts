import {
  ENTRY_KINDS,
  ExtRunner,
  resolveRunnerLimits,
  RUNNER_LIMIT_CEILINGS,
  type EntryKind,
  type RunnerHostAdapters,
  type RunnerLimits,
  type RunRequest,
} from "@codecast/ext-runner/effect";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { signedPayloadReader } from "./token-verifier";

export const EXT_RUN_PATH = "/ext/run";
export const EXT_RUN_PURPOSE = "ext-run";
export const EXT_RUN_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const EXT_RUN_MAX_TOKEN_TTL_MS = 5 * 60_000;
export const EXT_RUN_CLOCK_SKEW_MS = 30_000;

const EXTENSION_ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/u;
const ENTRY_NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/u;
const SECRET_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/u;
const MAX_SOURCE_CHARS = 900_000;
const MAX_GRANTS = 256;
const MAX_COLLECTIONS = 256;
const MAX_SECRETS = 64;
const MAX_SECRET_CHARS = 8_000;

export type ExtRunClaims = {
  readonly purpose: typeof EXT_RUN_PURPOSE;
  readonly audience: string;
  readonly extension_id: string;
  readonly issued_at_ms: number;
  readonly expires_at_ms: number;
};

export type ExtRunSecret = {
  readonly value: string;
  readonly origins: readonly string[];
};

export type ExtRunBody = {
  readonly extensionId: string;
  readonly source: string;
  readonly entry: { readonly kind: EntryKind; readonly name: string };
  readonly payload: unknown;
  readonly grants: readonly string[];
  readonly caller: {
    readonly read: readonly string[];
    readonly write: readonly string[];
  };
  readonly secrets: Readonly<Record<string, ExtRunSecret>>;
  readonly limits: RunnerLimits;
};

export type ExtRunRouteOptions = {
  readonly audience: string;
  readonly key: Uint8Array;
  readonly previousKey?: Uint8Array;
  readonly bodyTimeoutMs: number;
  readonly closing?: AbortSignal;
};

class ExtRunRefusal extends Data.TaggedError("ExtRunRefusal")<{
  readonly status: number;
  readonly error: string;
}> {}

const refuse = (status: number, error: string) =>
  new ExtRunRefusal({ status, error });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStringList = (value: unknown, max: number): value is string[] =>
  Array.isArray(value) &&
  value.length <= max &&
  value.every((item) => typeof item === "string" && item.length <= 512);

export function readExtRunClaims(
  payload: string | null,
  audience: string,
  now: number,
): ExtRunClaims | string {
  if (payload === null) return "invalid token";
  let claims: unknown;
  try {
    claims = JSON.parse(payload);
  } catch {
    return "invalid token";
  }
  if (!isRecord(claims)) return "invalid token";
  if (claims.purpose !== EXT_RUN_PURPOSE) return "wrong token purpose";
  if (claims.audience !== audience) return "wrong token audience";
  if (
    typeof claims.extension_id !== "string" ||
    !EXTENSION_ID_RE.test(claims.extension_id)
  )
    return "invalid token";
  const issued = claims.issued_at_ms;
  const expires = claims.expires_at_ms;
  if (
    typeof issued !== "number" ||
    typeof expires !== "number" ||
    !Number.isFinite(issued) ||
    !Number.isFinite(expires) ||
    expires <= issued ||
    expires - issued > EXT_RUN_MAX_TOKEN_TTL_MS
  )
    return "invalid token lifetime";
  if (issued > now + EXT_RUN_CLOCK_SKEW_MS) return "token not yet valid";
  if (expires <= now) return "token expired";
  return claims as ExtRunClaims;
}

function readLimits(value: unknown): RunnerLimits | string {
  if (value === undefined) return resolveRunnerLimits();
  if (!isRecord(value)) return "limits must be an object";
  const requested: Partial<Record<keyof RunnerLimits, number>> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (!(name in RUNNER_LIMIT_CEILINGS)) return `unknown limit ${name}`;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0)
      return `limit ${name} must be a non-negative number`;
    requested[name as keyof RunnerLimits] = raw;
  }
  return resolveRunnerLimits(requested);
}

const MAX_SECRET_ORIGINS = 16;

function readOrigin(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const origin = new URL(raw).origin;
    return origin === raw && origin.startsWith("https://") ? origin : undefined;
  } catch {
    return undefined;
  }
}

function readSecrets(
  value: unknown,
): Readonly<Record<string, ExtRunSecret>> | string {
  if (value === undefined) return {};
  if (!isRecord(value)) return "secrets must be an object";
  const entries = Object.entries(value);
  if (entries.length > MAX_SECRETS) return "too many secrets";
  const secrets: Record<string, ExtRunSecret> = Object.create(null);
  for (const [name, raw] of entries) {
    if (!SECRET_NAME_RE.test(name)) return `invalid secret name ${name}`;
    if (
      !isRecord(raw) ||
      typeof raw.value !== "string" ||
      raw.value.length > MAX_SECRET_CHARS ||
      !Array.isArray(raw.origins) ||
      raw.origins.length === 0 ||
      raw.origins.length > MAX_SECRET_ORIGINS
    )
      return `secret ${name} needs a value and its origins`;
    const origins = raw.origins.map(readOrigin);
    if (origins.some((origin) => origin === undefined))
      return `secret ${name} origins must be exact https origins`;
    secrets[name] = { value: raw.value, origins: origins as string[] };
  }
  return secrets;
}

export function secretAdapter(
  secrets: Readonly<Record<string, ExtRunSecret>>,
): NonNullable<RunnerHostAdapters["secret"]> {
  return (name, requestOrigin) => {
    if (!Object.hasOwn(secrets, name)) return undefined;
    const secret = secrets[name];
    const origin = secret.origins.includes(requestOrigin)
      ? requestOrigin
      : secret.origins[0];
    return { value: secret.value, origin };
  };
}

export function readExtRunBody(value: unknown): ExtRunBody | string {
  if (!isRecord(value)) return "body must be a JSON object";
  const known = new Set([
    "extensionId",
    "source",
    "entry",
    "payload",
    "grants",
    "caller",
    "secrets",
    "limits",
  ]);
  for (const key of Object.keys(value))
    if (!known.has(key)) return `unknown field ${key}`;
  const { extensionId, source, entry, grants, caller } = value;
  if (typeof extensionId !== "string" || !EXTENSION_ID_RE.test(extensionId))
    return "extensionId is invalid";
  if (
    typeof source !== "string" ||
    !source.trim() ||
    source.length > MAX_SOURCE_CHARS
  )
    return "source is required";
  if (
    !isRecord(entry) ||
    !ENTRY_KINDS.includes(entry.kind as EntryKind) ||
    typeof entry.name !== "string" ||
    !ENTRY_NAME_RE.test(entry.name)
  )
    return "entry is invalid";
  if (!isStringList(grants, MAX_GRANTS)) return "grants must list strings";
  if (
    !isRecord(caller) ||
    !isStringList(caller.read, MAX_COLLECTIONS) ||
    !isStringList(caller.write, MAX_COLLECTIONS)
  )
    return "caller must list read and write collections";
  const secrets = readSecrets(value.secrets);
  if (typeof secrets === "string") return secrets;
  const limits = readLimits(value.limits);
  if (typeof limits === "string") return limits;
  return {
    extensionId,
    source,
    entry: { kind: entry.kind as EntryKind, name: entry.name },
    payload: value.payload ?? null,
    grants: [...grants],
    caller: { read: [...caller.read], write: [...caller.write] },
    secrets,
    limits,
  };
}

type BodyRead =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "too_large" }
  | { readonly kind: "timeout" }
  | { readonly kind: "closing" };

async function readBoundedText(
  request: Request,
  maxBytes: number,
  timeoutMs: number,
  closing: AbortSignal | undefined,
): Promise<BodyRead> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes)
    return { kind: "too_large" };
  if (!request.body) return { kind: "text", text: "" };
  const reader = request.body.getReader();
  const stopped = new Promise<"timeout" | "closing">((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), timeoutMs);
    const onClosing = () => resolve("closing");
    if (closing?.aborted) onClosing();
    closing?.addEventListener("abort", onClosing, { once: true });
    const settle = () => {
      clearTimeout(timer);
      closing?.removeEventListener("abort", onClosing);
    };
    reader.closed.then(settle, settle);
  });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), stopped]);
      if (next === "timeout" || next === "closing") return { kind: next };
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) return { kind: "too_large" };
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return {
    kind: "text",
    text: new TextDecoder().decode(Buffer.concat(chunks)),
  };
}

const json = (status: number, body: unknown) => Response.json(body, { status });

export class ExtRunRoute extends Context.Service<
  ExtRunRoute,
  { handle(request: Request): Effect.Effect<Response> }
>()("@codecast/relay-app/ExtRunRoute") {
  static layer(options: ExtRunRouteOptions) {
    return Layer.effect(
      ExtRunRoute,
      Effect.gen(function* () {
        const runner = yield* ExtRunner;
        const readToken = signedPayloadReader(options.key, options.previousKey);
        const authenticate = (request: Request, now: number) => {
          const header = request.headers.get("authorization") ?? "";
          const match = /^Bearer (\S+)$/u.exec(header);
          if (!match) return refuse(401, "missing bearer token");
          const claims = readExtRunClaims(
            readToken(match[1]),
            options.audience,
            now,
          );
          return typeof claims === "string" ? refuse(401, claims) : claims;
        };
        const handle = Effect.fn("ExtRunRoute.handle")(function* (
          request: Request,
        ) {
          if (request.method !== "POST") return yield* refuse(405, "use POST");
          const now = Date.now();
          const claims = authenticate(request, now);
          if (claims instanceof ExtRunRefusal) return yield* claims;
          const read = yield* Effect.tryPromise({
            try: () =>
              readBoundedText(
                request,
                EXT_RUN_MAX_BODY_BYTES,
                options.bodyTimeoutMs,
                options.closing,
              ),
            catch: () => refuse(400, "body could not be read"),
          });
          if (read.kind === "too_large")
            return yield* refuse(413, "body is too large");
          if (read.kind === "timeout")
            return yield* refuse(408, "body did not arrive in time");
          if (read.kind === "closing")
            return yield* refuse(503, "relay is stopping");
          let parsed: unknown;
          try {
            parsed = JSON.parse(read.text);
          } catch {
            return yield* refuse(400, "body is not JSON");
          }
          const body = readExtRunBody(parsed);
          if (typeof body === "string") return yield* refuse(400, body);
          if (body.extensionId !== claims.extension_id)
            return yield* refuse(403, "token is for another extension");
          const runRequest: RunRequest = {
            extensionId: body.extensionId,
            source: body.source,
            entry: body.entry,
            payload: body.payload,
            grants: body.grants,
            caller: body.caller,
            now,
            limits: body.limits,
          };
          const adapters: RunnerHostAdapters = {
            secret: secretAdapter(body.secrets),
          };
          const result = yield* runner.run(runRequest, adapters).pipe(
            Effect.catchTag("RunnerRequestError", (error) =>
              Effect.fail(refuse(400, error.reason)),
            ),
            Effect.catchTag("RunnerClosedError", () =>
              Effect.fail(refuse(503, "runner is closed")),
            ),
          );
          return json(200, result);
        });
        return ExtRunRoute.of({
          handle: (request) =>
            handle(request).pipe(
              Effect.catchTag("ExtRunRefusal", (refusal) =>
                Effect.succeed(json(refusal.status, { error: refusal.error })),
              ),
            ),
        });
      }),
    );
  }
}
