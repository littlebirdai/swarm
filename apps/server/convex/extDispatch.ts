import { v } from "convex/values";
import { action, internalQuery } from "./functions";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internal } from "./_generated/api";
import {
  canReadConnector,
  secretFor,
  type ModManifest,
} from "@codecast/mods/mods";
import { appCall } from "./sources/app";
import { reachesMod } from "./modLocal";
import { decryptModSecret } from "./modSecrets";
import { guardedFetch } from "./lib/guardedFetch";
import { heldKeysFor } from "./lib/accessKeys";
import { grantRowFor, grantStateOf } from "./lib/extGrantRows";
import { authorizeExtensionCall } from "@codecast/mods/ext-grants";
import type { Id } from "./_generated/dataModel";
import { extRunRelayConfig, signExtRunToken } from "./lib/extRunToken";

const FETCH_TIMEOUT_MS = 20_000;
const MAX_RESPONSE = 1_000_000;

type Authorized =
  | {
      ok: true;
      mod: {
        _id: Id<"mods">;
        name: string;
        manifest: ModManifest;
      };
      scope: DispatchScope;
    }
  | { ok: false; error: string };

type DispatchMod = {
  user_id: Id<"users">;
  team_id?: Id<"teams">;
  shared?: boolean;
};

export type DispatchScope =
  | { key: string; workspace: "team"; team_id: Id<"teams"> }
  | { key: string; workspace: "personal" };

export function dispatchScope(mod: DispatchMod): DispatchScope {
  return mod.shared && mod.team_id
    ? { key: `team:${mod.team_id}`, workspace: "team", team_id: mod.team_id }
    : { key: `user:${mod.user_id}`, workspace: "personal" };
}

export const authorize = internalQuery({
  args: {
    mod_id: v.id("mods"),
    user_id: v.id("users"),
    capabilities: v.array(v.string()),
  },
  handler: async (ctx, args): Promise<Authorized> => {
    const mod = await ctx.db.get(args.mod_id);
    if (!mod || !(await reachesMod(ctx, args.user_id, mod)))
      return { ok: false, error: "this mod is not one you run" };
    const scope = dispatchScope(mod);
    const workspace = scope.key;
    const held = await heldKeysFor(ctx, args.user_id);
    const grant = grantStateOf(
      await grantRowFor(ctx, workspace, mod.name),
      mod.name,
      workspace,
    );
    for (const capability of args.capabilities) {
      const decision = authorizeExtensionCall({
        grant,
        capability,
        callerHasWorkspaceAccess: held.has(workspace),
      });
      if (!decision.allowed) return { ok: false, error: decision.message };
    }
    return {
      ok: true,
      mod: {
        _id: mod._id,
        name: mod.name,
        manifest: mod.manifest as ModManifest,
      },
      scope,
    };
  },
});

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function capabilitiesFor(method: string, callArgs: unknown[]): string[] | null {
  if (method === "connector.read") return [`read:${String(callArgs[0])}`];
  const init = callArgs[1] as { secret?: unknown } | undefined;
  const origin = originOf(String(callArgs[0]));
  if (!origin) return null;
  return [`net:${origin}`, `secret:${String(init?.secret ?? "")}`];
}

type Answer = {
  ok: boolean;
  status?: number;
  text?: string;
  json?: unknown;
  headers?: Record<string, string>;
  error?: string;
};

function withJson(text: string | undefined): { json?: unknown } {
  if (text === undefined) return {};
  try {
    return { json: JSON.parse(text) };
  } catch {
    return {};
  }
}

export const call = action({
  args: {
    mod_id: v.id("mods"),
    method: v.union(v.literal("connector.read"), v.literal("http.fetch")),
    args_json: v.string(),
  },
  handler: async (ctx, args): Promise<Answer> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { ok: false, error: "Not signed in" };
    let callArgs: unknown[];
    try {
      const parsed = JSON.parse(args.args_json) as unknown;
      callArgs = Array.isArray(parsed) ? parsed : [];
    } catch {
      return { ok: false, error: "args_json is not JSON" };
    }
    const capabilities = capabilitiesFor(args.method, callArgs);
    if (!capabilities) return { ok: false, error: "the URL is not valid" };
    const authorized: Authorized = await ctx.runQuery(
      internal.extDispatch.authorize,
      { mod_id: args.mod_id, user_id: userId, capabilities },
    );
    if (!authorized.ok) return { ok: false, error: authorized.error };
    const mod = authorized.mod;

    if (args.method === "connector.read") {
      const [source, reader, readerArgs] = callArgs as [
        string,
        string,
        Record<string, unknown> | undefined,
      ];
      if (!canReadConnector(mod.manifest, String(source)))
        return {
          ok: false,
          error: `permissions.connectors does not list "${source}"`,
        };
      const res = await appCall(
        ctx,
        "read",
        {
          user_id: userId,
          workspace: authorized.scope.workspace,
          ...(authorized.scope.workspace === "team"
            ? { team_id: authorized.scope.team_id }
            : {}),
          source: String(source),
          name: String(reader),
          args_json: readerArgs ? JSON.stringify(readerArgs) : undefined,
        },
        fetch,
      );
      return {
        ok: res.ok,
        status: res.status,
        text: res.text,
        ...withJson(res.text),
        error: res.error,
      };
    }

    const [url, init] = callArgs as [
      string,
      (
        | {
            method?: string;
            headers?: Record<string, string>;
            body?: string;
            secret?: string;
          }
        | undefined
      ),
    ];
    const allowed = secretFor(
      mod.manifest,
      String(init?.secret ?? ""),
      String(url),
    );
    if (!allowed.ok) return { ok: false, error: allowed.error };
    const enc = await ctx.runQuery(internal.modSecrets.secretValueEnc, {
      mod_id: mod._id,
      name: allowed.secret.name,
    });
    if (!enc)
      return {
        ok: false,
        error: `${allowed.secret.name} is not set: its author sets it on the Mods page (or cast mod secret set ${mod.name} ${allowed.secret.name})`,
      };
    const value = await decryptModSecret(enc);
    if (!value)
      return {
        ok: false,
        error: `${allowed.secret.name} can no longer be read (the deployment key changed): set it again`,
      };
    const header = allowed.secret.header ?? "Authorization";
    const headers: Record<string, string> = {};
    for (const [k, val] of Object.entries(init?.headers ?? {}))
      if (k.toLowerCase() !== header.toLowerCase()) headers[k] = String(val);
    headers[header] = allowed.secret.header ? value : `Bearer ${value}`;
    try {
      const res = await guardedFetch(String(url), {
        method: init?.method ?? "GET",
        headers,
        body: init?.body,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const text = await res.text();
      if (text.length > MAX_RESPONSE)
        return {
          ok: false,
          status: res.status,
          error: `the response is over ${MAX_RESPONSE / 1_000_000} MB`,
        };
      const contentType = res.headers.get("content-type");
      return {
        ok: res.ok,
        status: res.status,
        text,
        ...withJson(text),
        headers: contentType ? { "content-type": contentType } : {},
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
});

const SERVER_CAPABILITY_RE =
  /^(read|write|events|net|secret|model):|^sessions\.(send|start)$/;
const MAX_PAYLOAD_JSON = 256_000;
const RUN_TIMEOUT_MS = 130_000;

type ServerSecretRef = { name: string; origin: string };

type ServerRunTarget =
  | {
      ok: true;
      mod_id: Id<"mods">;
      extension_id: string;
      source: string;
      grants: string[];
      caller: { read: string[]; write: string[] };
      secrets: ServerSecretRef[];
    }
  | { ok: false; error: string };

export type ServerRunAnswer = {
  ok: boolean;
  value?: unknown;
  logs?: string[];
  phase?: string;
  error?: string;
  missingCapability?: string;
};

function collectionsOf(grants: readonly string[], op: "read" | "write") {
  return grants
    .filter((grant) => grant.startsWith(`${op}:`))
    .map((grant) => grant.slice(op.length + 1));
}

function secretRefs(
  manifest: ModManifest,
  grants: readonly string[],
): ServerSecretRef[] {
  const refs: ServerSecretRef[] = [];
  for (const grant of grants) {
    if (!grant.startsWith("secret:")) continue;
    const name = grant.slice("secret:".length);
    const declared = manifest.secrets?.find((secret) => secret.name === name);
    const origin = declared?.origins.find(
      (candidate) =>
        candidate.startsWith("https://") && grants.includes(`net:${candidate}`),
    );
    if (origin) refs.push({ name, origin });
  }
  return refs;
}

export const serverRunTarget = internalQuery({
  args: { mod_id: v.id("mods"), user_id: v.id("users") },
  handler: async (ctx, args): Promise<ServerRunTarget> => {
    const mod = await ctx.db.get(args.mod_id);
    if (!mod || !(await reachesMod(ctx, args.user_id, mod)))
      return { ok: false, error: "this mod is not one you run" };
    if (!mod.server_code)
      return { ok: false, error: `${mod.name} has no server half` };
    const workspace = dispatchScope(mod).key;
    const held = await heldKeysFor(ctx, args.user_id);
    if (!held.has(workspace))
      return {
        ok: false,
        error: "the caller has no access to this workspace",
      };
    const grant = grantStateOf(
      await grantRowFor(ctx, workspace, mod.name),
      mod.name,
      workspace,
    );
    if (grant.phase !== "granted")
      return {
        ok: false,
        error: `the extension grant for ${mod.name} is ${grant.phase}`,
      };
    const grants = grant.capabilities.filter((capability) =>
      SERVER_CAPABILITY_RE.test(capability),
    );
    return {
      ok: true,
      mod_id: mod._id,
      extension_id: mod.name,
      source: mod.server_code,
      grants,
      caller: {
        read: collectionsOf(grants, "read"),
        write: collectionsOf(grants, "write"),
      },
      secrets: secretRefs(mod.manifest as ModManifest, grants),
    };
  },
});

export const runServer = action({
  args: {
    mod_id: v.id("mods"),
    name: v.string(),
    payload_json: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<ServerRunAnswer> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { ok: false, error: "Not signed in" };
    const payloadJson = args.payload_json ?? "null";
    if (payloadJson.length > MAX_PAYLOAD_JSON)
      return { ok: false, error: "the payload is too large" };
    let payload: unknown;
    try {
      payload = JSON.parse(payloadJson);
    } catch {
      return { ok: false, error: "payload_json is not JSON" };
    }
    const target: ServerRunTarget = await ctx.runQuery(
      internal.extDispatch.serverRunTarget,
      { mod_id: args.mod_id, user_id: userId },
    );
    if (!target.ok) return { ok: false, error: target.error };
    const relay = extRunRelayConfig();
    if (!relay)
      return {
        ok: false,
        error:
          "server halves are not configured on this deployment (RELAY_URL, RELAY_AUDIENCE, RELAY_HMAC_KEY)",
      };
    const secrets: Record<string, { value: string; origin: string }> = {};
    for (const ref of target.secrets) {
      const enc: string | null = await ctx.runQuery(
        internal.modSecrets.secretValueEnc,
        { mod_id: target.mod_id, name: ref.name },
      );
      const value = enc ? await decryptModSecret(enc) : null;
      if (value) secrets[ref.name] = { value, origin: ref.origin };
    }
    const token = await signExtRunToken(relay, target.extension_id, Date.now());
    let response: Response;
    try {
      response = await fetch(`${relay.url}/ext/run`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          extensionId: target.extension_id,
          source: target.source,
          entry: { kind: "action", name: args.name },
          payload,
          grants: target.grants,
          caller: target.caller,
          secrets,
        }),
        signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
      });
    } catch (err) {
      return {
        ok: false,
        error: `the relay did not answer: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    let body: any;
    try {
      body = await response.json();
    } catch {
      return { ok: false, error: `the relay answered ${response.status}` };
    }
    if (!response.ok)
      return {
        ok: false,
        error: String(body?.error ?? `the relay answered ${response.status}`),
      };
    const phase = String(body?.phase ?? "failed");
    return {
      ok: phase === "completed",
      ...(body?.value !== undefined ? { value: body.value } : {}),
      logs: Array.isArray(body?.logs) ? body.logs.map(String) : [],
      phase,
      ...(body?.reason !== undefined ? { error: String(body.reason) } : {}),
      ...(body?.missingCapability !== undefined
        ? { missingCapability: String(body.missingCapability) }
        : {}),
    };
  },
});
