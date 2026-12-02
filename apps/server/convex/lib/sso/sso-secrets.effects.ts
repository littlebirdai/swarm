import { decryptRefreshToken, encryptRefreshToken } from "../../googleOAuth";
import { connectionKey } from "../../tokenConnectors";

export const SSO_CLIENT_SECRET_HKDF_INFO = "codecast-team-sso-client-secret-v1";
export const SSO_REQUEST_SECRETS_HKDF_INFO = "codecast-sso-sign-in-request-v1";
const FEATURE = "Enterprise SSO";

export type SsoRequestSecrets = { code_verifier: string; nonce: string };

export function encryptSsoClientSecret(secret: string): Promise<string> {
  return encryptRefreshToken(
    secret,
    connectionKey(FEATURE),
    SSO_CLIENT_SECRET_HKDF_INFO,
  );
}

export function decryptSsoClientSecret(enc: string): Promise<string | null> {
  return decryptRefreshToken(
    enc,
    connectionKey(FEATURE),
    SSO_CLIENT_SECRET_HKDF_INFO,
  );
}

export function encryptSsoRequestSecrets(
  secrets: SsoRequestSecrets,
): Promise<string> {
  return encryptRefreshToken(
    JSON.stringify(secrets),
    connectionKey(FEATURE),
    SSO_REQUEST_SECRETS_HKDF_INFO,
  );
}

export async function decryptSsoRequestSecrets(
  enc: string,
): Promise<SsoRequestSecrets | null> {
  const plain = await decryptRefreshToken(
    enc,
    connectionKey(FEATURE),
    SSO_REQUEST_SECRETS_HKDF_INFO,
  );
  if (!plain) return null;
  try {
    const parsed = JSON.parse(plain);
    return typeof parsed?.code_verifier === "string" &&
      typeof parsed?.nonce === "string"
      ? parsed
      : null;
  } catch {
    return null;
  }
}
