import {
  SWARM_SIGNING_KEY_ENV,
  parseSigningKeys,
  publicJwks,
  signSwarmRequest,
  type SwarmJwk,
  type SwarmJwks,
  type SignInput,
} from "@swarm/connectors/swarmSignature";

export const SIGNING_NOT_CONFIGURED = `Request signing not configured (${SWARM_SIGNING_KEY_ENV})`;

let cache: { raw: string; keys: SwarmJwk[] | null; error?: string } | null =
  null;

export function signingKeys(): { keys: SwarmJwk[] | null; error?: string } {
  const raw = process.env[SWARM_SIGNING_KEY_ENV]?.trim() ?? "";
  if (cache?.raw === raw) return cache;
  try {
    cache = { raw, keys: raw ? parseSigningKeys(raw) : null };
  } catch (e: any) {
    cache = { raw, keys: null, error: String(e?.message ?? e) };
  }
  return cache;
}

export function publishedKeys(): SwarmJwks {
  return publicJwks(signingKeys().keys ?? []);
}

export async function signatureHeaders(
  req: SignInput,
): Promise<
  { ok: true; headers: Record<string, string> } | { ok: false; error: string }
> {
  const { keys, error } = signingKeys();
  if (!keys) return { ok: false, error: error ?? SIGNING_NOT_CONFIGURED };
  return { ok: true, headers: await signSwarmRequest(req, keys[0]) };
}
