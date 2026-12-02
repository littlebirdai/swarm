import {
  brokerUpstreamRequest,
  MAX_BROKER_RESULT_BYTES,
  parseBrokerUpstreamReply,
  type BrokerUpstreamMethod,
  type BrokerUpstreamReply,
} from "@codecast/connectors/mcp-broker-upstream";
import { brokerCredentialPinRefusal } from "@codecast/connectors/mcp-broker-credential-pin";
import {
  brokerEndpointRefusal,
  scrubBrokerText,
} from "@codecast/connectors/mcp-broker-policy";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { computeWorkspaceKey } from "./accessKeys";
import { guardedFetch, ownHosts } from "./guardedFetch";
import { readBodyCapped, TOKEN_HTTP_TIMEOUT_MS } from "./tokenHttp";
import { readTokenCredential } from "../tokenConnectors";

const OWN_HOSTS = ["codecast.sh", "convex.cloud", "convex.site"];
const OAUTH_PROVIDERS = new Set(["linear", "notion"]);

export function brokerOwnHosts(): string[] {
  return [...OWN_HOSTS, ...ownHosts()];
}

export type BrokerCredential =
  | { ok: true; token: string }
  | { ok: false; error: string };

export type BrokerInstallationRow = {
  provider: string;
  team_id?: Id<"teams">;
  scope_user_id?: Id<"users">;
  connected_by: Id<"users">;
  config: Record<string, string>;
  pending: boolean;
};

export function installationWorkspace(
  install: Pick<
    BrokerInstallationRow,
    "team_id" | "scope_user_id" | "connected_by"
  >,
): string | null {
  if (install.scope_user_id)
    return computeWorkspaceKey({ user_id: install.scope_user_id }, null);
  if (install.team_id)
    return computeWorkspaceKey(
      { user_id: install.connected_by, team_id: install.team_id },
      null,
    );
  return null;
}

export async function brokerCredential(
  ctx: { runQuery: any; runAction: any },
  installationId: Id<"app_installations"> | undefined,
  target: { endpointUrl: string; workspace: string },
): Promise<BrokerCredential> {
  if (!installationId) return { ok: true, token: "" };
  const install: BrokerInstallationRow | null = await ctx.runQuery(
    internal.mcpBrokerForward.installationRow,
    { installation_id: installationId },
  );
  if (!install || install.pending)
    return { ok: false, error: "no_credential: the credential was removed" };
  if (installationWorkspace(install) !== target.workspace)
    return { ok: false, error: "credential belongs to another workspace" };
  const pinRefusal = brokerCredentialPinRefusal({
    provider: install.provider,
    config: install.config,
    endpointUrl: target.endpointUrl,
  });
  if (pinRefusal) return { ok: false, error: pinRefusal };
  if (OAUTH_PROVIDERS.has(install.provider)) {
    const scope = install.scope_user_id
      ? { user_id: install.scope_user_id }
      : { team_id: install.team_id };
    const fresh: { ok: boolean; token?: string; error?: string } =
      await ctx.runAction(internal.oauthConnectors.getFreshAccessToken, {
        provider: install.provider,
        ...scope,
      });
    return fresh.ok && fresh.token
      ? { ok: true, token: fresh.token }
      : { ok: false, error: fresh.error ?? "no_credential" };
  }
  const read = await readTokenCredential(ctx, installationId);
  return read.ok
    ? { ok: true, token: read.token }
    : { ok: false, error: read.error };
}

export async function callBrokerUpstream(input: {
  endpointUrl: string;
  method: BrokerUpstreamMethod;
  params: Record<string, unknown>;
  id: string;
  token: string;
}): Promise<BrokerUpstreamReply> {
  const secrets = input.token ? [input.token] : [];
  const refusal = brokerEndpointRefusal(input.endpointUrl, brokerOwnHosts());
  if (refusal) return { ok: false, message: refusal };
  try {
    const response = await guardedFetch(input.endpointUrl, {
      ...brokerUpstreamRequest(input),
      signal: AbortSignal.timeout(TOKEN_HTTP_TIMEOUT_MS),
    });
    const body = await readBodyCapped(response, MAX_BROKER_RESULT_BYTES);
    if (!body) return { ok: false, message: "upstream reply is too large" };
    return parseBrokerUpstreamReply(
      {
        status: response.status,
        contentType: response.headers.get("content-type"),
        text: new TextDecoder().decode(body),
      },
      secrets,
    );
  } catch (error) {
    return {
      ok: false,
      message: scrubBrokerText(
        error instanceof Error ? error.message : String(error),
        secrets,
      ).slice(0, 2_000),
    };
  }
}
