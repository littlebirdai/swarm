export type PasskeyJson = Record<string, any>;

export type PasskeyBegun<Grant extends string = string> =
  | { challenge_id: string; options: PasskeyJson; grant?: Grant }
  | { error: string; needs_passkey?: boolean };

export interface PasskeyAdapter<Action extends string = string, Grant extends string = string> {
  begin: (action: Action, target: string) => Promise<PasskeyBegun<Grant>>;
  enroll: (grant?: Grant) => Promise<PasskeyBegun<Grant>>;
  get: (request: PasskeyJson) => Promise<PasskeyJson>;
  create: (request: PasskeyJson) => Promise<PasskeyJson>;
  finishPresence: (challengeId: string, response: PasskeyJson) => Promise<{ error: string } | { granted: true }>;
  finishRegistration: (
    challengeId: string,
    response: PasskeyJson,
    name: string,
  ) => Promise<{ error: string } | { id: string }>;
  name: string;
}

export type PasskeyErrorText = {
  byCode: Readonly<Record<string, string>>;
  fallback: string;
};

export const PASSKEYS_UNCONFIGURED = Symbol("passkeys unconfigured");
export type PasskeysUnconfigured = typeof PASSKEYS_UNCONFIGURED;

const b64url = (s: unknown) =>
  typeof s === "string" ? s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : s;

const TRANSPORTS = new Set(["usb", "nfc", "ble", "hybrid", "internal"]);

function descriptor(d: PasskeyJson): PasskeyJson {
  const transports = Array.isArray(d.transports)
    ? d.transports.filter((t: string) => TRANSPORTS.has(t))
    : undefined;
  return {
    id: b64url(d.id),
    type: "public-key",
    ...(transports?.length ? { transports } : {}),
  };
}

export function toGetRequest(o: PasskeyJson): PasskeyJson {
  return {
    challenge: b64url(o.challenge),
    rpId: o.rpId,
    ...(o.timeout ? { timeout: o.timeout } : {}),
    ...(o.userVerification ? { userVerification: o.userVerification } : {}),
    ...(o.allowCredentials?.length ? { allowCredentials: o.allowCredentials.map(descriptor) } : {}),
  };
}

export function toCreateRequest(o: PasskeyJson): PasskeyJson {
  return {
    rp: o.rp,
    user: { ...o.user, id: b64url(o.user?.id) },
    challenge: b64url(o.challenge),
    pubKeyCredParams: o.pubKeyCredParams,
    ...(o.timeout ? { timeout: o.timeout } : {}),
    ...(o.authenticatorSelection ? { authenticatorSelection: o.authenticatorSelection } : {}),
    ...(o.attestation && o.attestation !== "none" ? { attestation: o.attestation } : {}),
    ...(o.excludeCredentials?.length ? { excludeCredentials: o.excludeCredentials.map(descriptor) } : {}),
  };
}

export function toResponseJSON(c: PasskeyJson): PasskeyJson {
  const id = b64url(c.id ?? c.rawId);
  const response: PasskeyJson = {};
  for (const [k, v] of Object.entries(c.response ?? {}))
    response[k] = k === "transports" || k === "publicKeyAlgorithm" ? v : b64url(v);
  return {
    ...c,
    id,
    rawId: b64url(c.rawId ?? id),
    type: "public-key",
    response,
    clientExtensionResults: c.clientExtensionResults ?? {},
  };
}

const UNCONFIGURED_CODES = new Set(["NotSupported", "BadConfiguration"]);
const UNCONFIGURED_TEXT = /not associated with domain|cannot be validated|associated domain|asset ?links/i;
const CANCEL_CODES = new Set(["UserCancelled", "Interrupted"]);

export function classifyPasskeyError(
  e: unknown,
  text: PasskeyErrorText,
): "cancel" | PasskeysUnconfigured | string {
  const err = (e ?? {}) as { error?: string; code?: string; message?: string };
  const code = err.error ?? err.code ?? "";
  const message = err.message ?? "";
  if (CANCEL_CODES.has(code) || /cancel/i.test(code)) return "cancel";
  if (UNCONFIGURED_CODES.has(code) || UNCONFIGURED_TEXT.test(message)) return PASSKEYS_UNCONFIGURED;
  return text.byCode[code] ?? (message || text.fallback);
}

async function ceremony(
  run: () => Promise<PasskeyJson>,
  text: PasskeyErrorText,
): Promise<PasskeyJson | null | PasskeysUnconfigured> {
  try {
    return toResponseJSON(await run());
  } catch (e) {
    const meaning = classifyPasskeyError(e, text);
    if (meaning === "cancel") return null;
    if (meaning === PASSKEYS_UNCONFIGURED) return PASSKEYS_UNCONFIGURED;
    throw new Error(meaning);
  }
}

async function enroll<Action extends string, Grant extends string>(
  adapter: PasskeyAdapter<Action, Grant>,
  text: PasskeyErrorText,
  grant?: Grant,
): Promise<true | null | PasskeysUnconfigured> {
  const opened = await adapter.enroll(grant);
  if ("error" in opened) throw new Error(opened.error);
  const response = await ceremony(() => adapter.create(toCreateRequest(opened.options)), text);
  if (!response || response === PASSKEYS_UNCONFIGURED) return response;
  const stored = await adapter.finishRegistration(opened.challenge_id, response, adapter.name);
  if ("error" in stored) throw new Error(stored.error);
  return true;
}

export async function confirmPresenceWithPasskey<Action extends string, Grant extends string>(
  action: Action,
  target: string,
  adapter: PasskeyAdapter<Action, Grant>,
  text: PasskeyErrorText,
): Promise<Grant | null | PasskeysUnconfigured> {
  let opened = await adapter.begin(action, target);
  if ("needs_passkey" in opened && opened.needs_passkey) {
    const made = await enroll(adapter, text);
    if (made !== true) return made;
    opened = await adapter.begin(action, target);
  }
  if ("error" in opened) throw new Error(opened.error);
  const { challenge_id, grant, options } = opened;
  const response = await ceremony(() => adapter.get(toGetRequest(options)), text);
  if (!response || response === PASSKEYS_UNCONFIGURED) return response;
  const done = await adapter.finishPresence(challenge_id, response);
  if ("error" in done) throw new Error(done.error);
  return grant ?? null;
}

export async function addPasskeyWithPresence<Action extends string, Grant extends string>(
  hasPasskeys: boolean,
  confirmAdd: { action: Action; target: string },
  adapter: PasskeyAdapter<Action, Grant>,
  text: PasskeyErrorText,
): Promise<boolean | PasskeysUnconfigured> {
  let grant: Grant | undefined;
  if (hasPasskeys) {
    const granted = await confirmPresenceWithPasskey(confirmAdd.action, confirmAdd.target, adapter, text);
    if (granted === PASSKEYS_UNCONFIGURED) return PASSKEYS_UNCONFIGURED;
    if (!granted) return false;
    grant = granted;
  }
  const made = await enroll(adapter, text, grant);
  return made === PASSKEYS_UNCONFIGURED ? PASSKEYS_UNCONFIGURED : made === true;
}
