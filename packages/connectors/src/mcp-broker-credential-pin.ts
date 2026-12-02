export const BROKER_OAUTH_MCP_ORIGINS: Readonly<
  Record<string, readonly string[]>
> = {
  linear: ["https://mcp.linear.app"],
  notion: ["https://mcp.notion.com"],
};

export const BROKER_TOKEN_ORIGIN_KEYS: Readonly<Record<string, string>> = {
  sentry: "host",
  posthog: "host",
  app: "base_url",
};

function httpsOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function brokerCredentialOrigins(
  provider: string,
  config: Readonly<Record<string, string>> | undefined,
): string[] {
  const fixed = BROKER_OAUTH_MCP_ORIGINS[provider];
  if (fixed) return [...fixed];
  const key = BROKER_TOKEN_ORIGIN_KEYS[provider];
  if (!key) return [];
  const origin = httpsOrigin(config?.[key]);
  return origin ? [origin] : [];
}

export function brokerCredentialPinRefusal(input: {
  provider: string;
  config: Readonly<Record<string, string>> | undefined;
  endpointUrl: string;
}): string | null {
  const allowed = brokerCredentialOrigins(input.provider, input.config);
  if (!allowed.length)
    return `a ${input.provider} credential has no known server to send it to`;
  const origin = httpsOrigin(input.endpointUrl);
  if (!origin || !allowed.includes(origin))
    return `a ${input.provider} credential goes only to ${allowed.join(" or ")}`;
  return null;
}
