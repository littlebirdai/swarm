import {
  base64urlDecode,
  base64urlEncode,
} from "@codecast/connectors/codecastSignature";

export const EXT_RUN_PURPOSE = "ext-run";
export const EXT_RUN_TOKEN_TTL_MS = 60_000;

const RELAY_ID_RE = /^[A-Za-z0-9_:-]{1,128}$/;
const encoder = new TextEncoder();

export type ExtRunRelay = {
  url: string;
  audience: string;
  key: NonNullable<ReturnType<typeof base64urlDecode>>;
};

export function extRunRelayConfig(
  env: Record<string, string | undefined> = process.env,
): ExtRunRelay | null {
  const audience = env.RELAY_AUDIENCE;
  const secret = env.RELAY_HMAC_KEY;
  const rawUrl = env.RELAY_URL;
  if (!audience || !RELAY_ID_RE.test(audience) || !secret || !rawUrl)
    return null;
  const key = base64urlDecode(secret);
  if (!key || key.length < 32 || base64urlEncode(key) !== secret) return null;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return { url: url.origin, audience, key };
}

export async function signExtRunToken(
  relay: ExtRunRelay,
  extensionId: string,
  now: number,
): Promise<string> {
  const claims = {
    purpose: EXT_RUN_PURPOSE,
    audience: relay.audience,
    extension_id: extensionId,
    issued_at_ms: now,
    expires_at_ms: now + EXT_RUN_TOKEN_TTL_MS,
  };
  const signingInput = `v1.${base64urlEncode(encoder.encode(JSON.stringify(claims)))}`;
  const signingKey = await crypto.subtle.importKey(
    "raw",
    relay.key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", signingKey, encoder.encode(signingInput)),
  );
  return `${signingInput}.${base64urlEncode(signature)}`;
}
