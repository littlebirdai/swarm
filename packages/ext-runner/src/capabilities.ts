import { internalHostRefusal } from "@codecast/network/internalHost";

export type ServerCapability =
  | { readonly kind: "read"; readonly collection: string }
  | { readonly kind: "write"; readonly collection: string }
  | { readonly kind: "events"; readonly event: string }
  | { readonly kind: "net"; readonly origin: string }
  | { readonly kind: "secret"; readonly name: string }
  | { readonly kind: "sessions.send" }
  | { readonly kind: "sessions.start" }
  | { readonly kind: "model"; readonly budget: number };

export type CallerAccess = {
  readonly read: readonly string[];
  readonly write: readonly string[];
};

export type CapabilityCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly capability: string;
      readonly reason: string;
    };

const NAME = /^[A-Za-z0-9_.-]+$/;

const allowed: CapabilityCheck = { ok: true };

function denied(capability: string, reason?: string): CapabilityCheck {
  return {
    ok: false,
    capability,
    reason: reason ?? `Missing capability: ${capability}`,
  };
}

function canonicalOrigin(raw: string): string | undefined {
  if (raw.includes("*")) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return undefined;
    if (url.username || url.password) return undefined;
    if (internalHostRefusal(url.origin) !== null) return undefined;
    return url.origin === raw ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

export function parseServerCapability(
  raw: string,
): ServerCapability | undefined {
  if (raw === "sessions.send") return { kind: "sessions.send" };
  if (raw === "sessions.start") return { kind: "sessions.start" };
  const colon = raw.indexOf(":");
  if (colon <= 0) return undefined;
  const kind = raw.slice(0, colon);
  const value = raw.slice(colon + 1);
  if (!value || value.includes("*")) return undefined;
  switch (kind) {
    case "read":
    case "write":
      return NAME.test(value) ? { kind, collection: value } : undefined;
    case "events":
      return NAME.test(value) ? { kind, event: value } : undefined;
    case "secret":
      return NAME.test(value) ? { kind, name: value } : undefined;
    case "net": {
      const origin = canonicalOrigin(value);
      return origin ? { kind, origin } : undefined;
    }
    case "model": {
      const budget = Number(value);
      return Number.isInteger(budget) && budget > 0
        ? { kind, budget }
        : undefined;
    }
    default:
      return undefined;
  }
}

export function formatServerCapability(capability: ServerCapability): string {
  switch (capability.kind) {
    case "read":
    case "write":
      return `${capability.kind}:${capability.collection}`;
    case "events":
      return `events:${capability.event}`;
    case "net":
      return `net:${capability.origin}`;
    case "secret":
      return `secret:${capability.name}`;
    case "model":
      return `model:${capability.budget}`;
    case "sessions.send":
    case "sessions.start":
      return capability.kind;
  }
}

export class GrantSet {
  readonly #granted: ReadonlySet<string>;
  readonly invalid: readonly string[];

  constructor(grants: readonly string[]) {
    const granted = new Set<string>();
    const invalid: string[] = [];
    for (const raw of grants) {
      const parsed = parseServerCapability(raw);
      if (parsed) granted.add(formatServerCapability(parsed));
      else invalid.push(raw);
    }
    this.#granted = granted;
    this.invalid = invalid;
  }

  has(capability: string): boolean {
    return this.#granted.has(capability);
  }

  modelBudget(): number {
    let budget = 0;
    for (const raw of this.#granted) {
      const parsed = parseServerCapability(raw);
      if (parsed?.kind === "model") budget = Math.max(budget, parsed.budget);
    }
    return budget;
  }
}

function requireGrant(grants: GrantSet, capability: string): CapabilityCheck {
  return grants.has(capability) ? allowed : denied(capability);
}

export function checkEvent(grants: GrantSet, event: string): CapabilityCheck {
  if (!NAME.test(event)) return denied(`events:${event}`, "Invalid event name");
  return requireGrant(grants, `events:${event}`);
}

export function checkCollection(
  grants: GrantSet,
  caller: CallerAccess,
  op: "read" | "write",
  collection: string,
): CapabilityCheck {
  const capability = `${op}:${collection}`;
  if (!NAME.test(collection))
    return denied(capability, "Invalid collection name");
  const granted = requireGrant(grants, capability);
  if (!granted.ok) return granted;
  return caller[op].includes(collection)
    ? allowed
    : denied(
        capability,
        `Caller has no ${op} access to ${collection}; extension grants cannot widen it`,
      );
}

export function checkSessions(
  grants: GrantSet,
  op: "sessions.send" | "sessions.start",
): CapabilityCheck {
  return requireGrant(grants, op);
}

export type NetCheck =
  | { readonly ok: true; readonly origin: string; readonly url: string }
  | {
      readonly ok: false;
      readonly capability: string;
      readonly reason: string;
    };

export function checkNet(grants: GrantSet, target: string): NetCheck {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return {
      ok: false,
      capability: `net:${target}`,
      reason: "Invalid URL",
    };
  }
  const capability = `net:${url.origin}`;
  if (url.protocol !== "https:")
    return { ok: false, capability, reason: "Only https is allowed" };
  if (url.username || url.password)
    return { ok: false, capability, reason: "Credentials in URL are refused" };
  const refusal = internalHostRefusal(url.href);
  if (refusal !== null)
    return { ok: false, capability, reason: `Refused host: ${refusal}` };
  if (!grants.has(capability))
    return {
      ok: false,
      capability,
      reason: `Missing capability: ${capability}`,
    };
  return { ok: true, origin: url.origin, url: url.href };
}

export function checkSecret(
  grants: GrantSet,
  name: string,
  secretOrigin: string | undefined,
  requestOrigin: string,
): CapabilityCheck {
  const capability = `secret:${name}`;
  const granted = requireGrant(grants, capability);
  if (!granted.ok) return granted;
  if (secretOrigin === undefined)
    return denied(capability, `Secret ${name} is not configured`);
  return secretOrigin === requestOrigin
    ? allowed
    : denied(
        capability,
        `Secret ${name} is bound to ${secretOrigin}, not ${requestOrigin}`,
      );
}
