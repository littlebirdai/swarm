import { sha256Hex } from "@codecast/edge-contract/sha256";
import { internalHostRefusal } from "@codecast/network/internalHost";
import {
  BROKER_CALL_DIGEST_PATTERN,
  transitionBrokerCall,
  type BrokerCallState,
} from "./mcp-broker-state";

export type BrokerToolClassification = "read" | "write";

export const BROKER_WORKER_PERMISSION_MODES = [
  "default",
  "plan",
  "acceptEdits",
  "auto",
  "bypassPermissions",
  "dangerouslySkipPermissions",
] as const;
export type BrokerWorkerPermissionMode =
  (typeof BROKER_WORKER_PERMISSION_MODES)[number];

export const MAX_READ_ALLOWLIST_ENTRIES = 256;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/u;

export function isBrokerToolName(name: string): boolean {
  return TOOL_NAME_PATTERN.test(name);
}

export function normalizeReadAllowlist(entries: readonly unknown[]): string[] {
  const names = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== "string") continue;
    const name = entry.trim();
    if (!isBrokerToolName(name)) continue;
    names.add(name);
  }
  return [...names].sort().slice(0, MAX_READ_ALLOWLIST_ENTRIES);
}

export function classifyBrokerTool(input: {
  toolName: string;
  readAllowlist: readonly string[];
  workerPermissionMode?: string;
}): BrokerToolClassification {
  if (!isBrokerToolName(input.toolName)) return "write";
  return normalizeReadAllowlist(input.readAllowlist).includes(input.toolName)
    ? "read"
    : "write";
}

export function admitBrokerCall(input: {
  toolName: string;
  readAllowlist: readonly string[];
  workerPermissionMode?: string;
}): { classification: BrokerToolClassification; state: BrokerCallState } {
  const classification = classifyBrokerTool(input);
  const checked = transitionBrokerCall("received", { type: "check_policy" });
  const next = transitionBrokerCall(checked.state, {
    type: classification === "read" ? "allow_read" : "require_approval",
  });
  return { classification, state: next.state };
}

export function canonicalBrokerJson(value: unknown): string {
  return canonicalJson(value) ?? "null";
}

function canonicalJson(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new TypeError("A call digest cannot hold a non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item) ?? "null").join(",")}]`;
  if (typeof value === "object") {
    const fields = Object.keys(value)
      .sort()
      .flatMap((key) => {
        const text = canonicalJson((value as Record<string, unknown>)[key]);
        return text === undefined ? [] : [`${JSON.stringify(key)}:${text}`];
      });
    return `{${fields.join(",")}}`;
  }
  throw new TypeError(`A call digest cannot hold a ${typeof value}`);
}

export type BrokerCallDigestInput = {
  workspace: string;
  connectorId: string;
  toolName: string;
  args: unknown;
};

export function computeBrokerCallDigest(input: BrokerCallDigestInput): string {
  const payload = canonicalBrokerJson({
    v: 1,
    workspace: input.workspace,
    connectorId: input.connectorId,
    toolName: input.toolName,
    args: input.args ?? null,
  });
  return `sha256:${sha256Hex(payload)}`;
}

export function brokerCallDigestMatches(
  input: BrokerCallDigestInput,
  presentedDigest: string,
): boolean {
  return (
    BROKER_CALL_DIGEST_PATTERN.test(presentedDigest) &&
    computeBrokerCallDigest(input) === presentedDigest
  );
}

const REDACTED = "[redacted]";
const MIN_SECRET_LENGTH = 6;
const SECRET_KEY_NAMES =
  "access_token|refresh_token|id_token|authorization|api_key|apikey|token|secret|client_secret|password";
const SECRET_KEY = new RegExp(`^(?:${SECRET_KEY_NAMES})$`, "iu");
const BEARER_PATTERN =
  /\b(bearer|token|basic|access_token|refresh_token|id_token|api_key|apikey|client_secret)(\s+|=|:\s*)[A-Za-z0-9._~+/=-]{8,}/giu;
const QUOTED_SECRET_FIELD = new RegExp(
  `("(?:${SECRET_KEY_NAMES})"\\s*:\\s*")(?:\\\\.|[^"\\\\])*(")`,
  "giu",
);
const ESCAPED_SECRET_FIELD = new RegExp(
  `(\\\\"(?:${SECRET_KEY_NAMES})\\\\"\\s*:\\s*\\\\")(?:\\\\\\\\(?:\\\\.|[^\\\\])|\\\\[^"\\\\]|[^\\\\])*(\\\\")`,
  "giu",
);

function base64Forms(secret: string): string[] {
  const forms: string[] = [];
  for (const plain of [secret, `Bearer ${secret}`, `:${secret}`]) {
    try {
      const encoded = btoa(plain);
      forms.push(encoded, encoded.replace(/=+$/u, ""));
    } catch {
      continue;
    }
  }
  return forms;
}

function secretForms(secret: string): string[] {
  const escaped = JSON.stringify(secret).slice(1, -1);
  return [
    ...new Set([
      JSON.stringify(escaped).slice(1, -1),
      escaped,
      encodeURIComponent(secret),
      ...base64Forms(secret),
      secret,
    ]),
  ];
}

export function scrubBrokerText(
  text: string,
  secrets: readonly string[],
): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length < MIN_SECRET_LENGTH) continue;
    for (const form of secretForms(secret))
      out = out.split(form).join(REDACTED);
  }
  return out
    .replace(ESCAPED_SECRET_FIELD, `$1${REDACTED}$2`)
    .replace(QUOTED_SECRET_FIELD, `$1${REDACTED}$2`)
    .replace(BEARER_PATTERN, `$1$2${REDACTED}`);
}

export function scrubBrokerValue(
  value: unknown,
  secrets: readonly string[],
): unknown {
  if (typeof value === "string") return scrubBrokerText(value, secrets);
  if (Array.isArray(value))
    return value.map((item) => scrubBrokerValue(item, secrets));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        scrubBrokerText(key, secrets),
        SECRET_KEY.test(key) ? REDACTED : scrubBrokerValue(item, secrets),
      ]),
    );
  return value;
}

export const DEFAULT_BROKER_APPROVAL_TTL_MS = 10 * 60 * 1000;

export function brokerEndpointRefusal(
  endpointUrl: string,
  ownHosts: readonly string[] = [],
): string | null {
  const refusal = internalHostRefusal(endpointUrl, ownHosts);
  if (refusal) return refusal;
  const url = new URL(endpointUrl);
  if (url.protocol !== "https:") return "a broker endpoint must use https";
  if (url.username || url.password)
    return "a broker endpoint cannot carry credentials";
  return null;
}
