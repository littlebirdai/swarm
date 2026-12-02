export const EXT_GRANT_PHASES = [
  "uninstalled",
  "requested",
  "granted",
  "suspended",
  "revoked",
] as const;
export type ExtGrantPhase = (typeof EXT_GRANT_PHASES)[number];

export const EXT_GRANT_EVENT_TYPES = [
  "request_install",
  "approve_grant",
  "update_capabilities",
  "suspend",
  "resume",
  "revoke",
  "uninstall",
] as const;
export type ExtGrantEventType = (typeof EXT_GRANT_EVENT_TYPES)[number];

export type ExtGrantActor = {
  userId: string;
  teamRole?: "admin" | "member" | null;
};

export type ExtGrantState = {
  phase: ExtGrantPhase;
  extensionId: string;
  versionRange: string;
  workspace: string;
  capabilities: string[];
  requestedCapabilities: string[];
  grantedBy: string | null;
  requestedBy: string | null;
  machineId?: string;
  grantedByMachineOwner?: boolean;
  updatedAt: number;
};

export type ExtGrantEvent =
  | {
      type: "request_install";
      actor: ExtGrantActor;
      versionRange: string;
      capabilities: string[];
      now: number;
    }
  | {
      type: "approve_grant" | "update_capabilities";
      actor: ExtGrantActor;
      capabilities: string[];
      machineId?: string;
      grantedByMachineOwner?: boolean;
      now: number;
    }
  | {
      type: "resume";
      actor: ExtGrantActor;
      machineId?: string;
      grantedByMachineOwner?: boolean;
      now: number;
    }
  | {
      type: "suspend" | "revoke" | "uninstall";
      actor: ExtGrantActor;
      now: number;
    };

export type ExtGrantRefusalReason =
  | "invalid_transition"
  | "not_authorized"
  | "invalid_capability"
  | "host_unrestricted_requires_machine_owner"
  | "invalid_version_range";

export type ExtGrantTransition =
  | { ok: true; state: ExtGrantState }
  | { ok: false; reason: ExtGrantRefusalReason; message: string };

export function initialExtGrant(
  extensionId: string,
  workspace: string,
): ExtGrantState {
  return {
    phase: "uninstalled",
    extensionId,
    versionRange: "",
    workspace,
    capabilities: [],
    requestedCapabilities: [],
    grantedBy: null,
    requestedBy: null,
    updatedAt: 0,
  };
}

export type ParsedExtCapability =
  | { kind: "read" | "write"; collection: string }
  | { kind: "events"; eventKind: string }
  | { kind: "net" | "host.net"; origin: string }
  | { kind: "secret"; name: string }
  | { kind: "sessions.send" | "sessions.start" | "host.unrestricted" }
  | { kind: "host.fs"; path: string }
  | { kind: "host.exec"; command: string }
  | { kind: "provider"; agent: string }
  | { kind: "model"; budget: number };

const COLLECTION_RE = /^(ext\.)?[a-z][a-z0-9_]{0,39}$/;
const EVENT_KIND_RE = /^[a-z][a-z0-9_.:-]{0,63}$/;
const SECRET_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const AGENT_RE = /^[a-z][a-z0-9_-]{0,39}$/;
const BUDGET_RE = /^(0|[1-9][0-9]{0,6})(\.[0-9]{1,2})?$/;
const COMMAND_RE = /^[A-Za-z0-9_./+-]{1,256}$/;
const VERSION_RANGE_RE = /^[0-9A-Za-z.^~<>=| -]{1,64}$/;
const BARE_CAPABILITIES = new Set([
  "sessions.send",
  "sessions.start",
  "host.unrestricted",
]);

function parseOrigin(value: string): string | null {
  if (!/^https?:\/\/[^/?#]+$/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    return url.origin === value ? value : null;
  } catch {
    return null;
  }
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function parseHostPath(value: string): string | null {
  if (!(value.startsWith("/") || value.startsWith("~/"))) return null;
  if (value === "/" || value === "~/" || value.length > 1024) return null;
  if (value.includes("\\") || CONTROL_CHAR_RE.test(value)) return null;
  const rest = value.slice(value.startsWith("~/") ? 2 : 1);
  const body = rest.endsWith("/") ? rest.slice(0, -1) : rest;
  const segments = body.split("/");
  if (segments.some((segment) => segment === "" || /^\.+$/.test(segment)))
    return null;
  return value;
}

export function parseExtCapability(
  capability: string,
):
  | { ok: true; capability: ParsedExtCapability }
  | { ok: false; message: string } {
  const invalid = (why: string) => ({
    ok: false as const,
    message: `Invalid capability "${capability}": ${why}`,
  });
  if (typeof capability !== "string" || !capability)
    return invalid("empty capability");
  if (capability.includes("*"))
    return invalid("wildcards are not allowed; name each capability");
  if (BARE_CAPABILITIES.has(capability))
    return {
      ok: true,
      capability: {
        kind: capability as
          | "sessions.send"
          | "sessions.start"
          | "host.unrestricted",
      },
    };
  const colon = capability.indexOf(":");
  if (colon <= 0) return invalid("unknown capability");
  const kind = capability.slice(0, colon);
  const arg = capability.slice(colon + 1);
  if (!arg) return invalid("missing argument");
  switch (kind) {
    case "read":
    case "write":
      return COLLECTION_RE.test(arg)
        ? { ok: true, capability: { kind, collection: arg } }
        : invalid("collection must be a lowercase name");
    case "events":
      return EVENT_KIND_RE.test(arg)
        ? { ok: true, capability: { kind, eventKind: arg } }
        : invalid("event kind must be a lowercase name");
    case "net":
    case "host.net": {
      const origin = parseOrigin(arg);
      return origin
        ? { ok: true, capability: { kind, origin } }
        : invalid("origin must be an exact http(s) origin with no path");
    }
    case "secret":
      return SECRET_NAME_RE.test(arg)
        ? { ok: true, capability: { kind, name: arg } }
        : invalid("secret name must be letters, digits and underscores");
    case "host.fs": {
      const path = parseHostPath(arg);
      return path
        ? { ok: true, capability: { kind, path } }
        : invalid("path must be absolute with no .. segments");
    }
    case "host.exec":
      return COMMAND_RE.test(arg)
        ? { ok: true, capability: { kind, command: arg } }
        : invalid("command must be one program name or path");
    case "provider":
      return AGENT_RE.test(arg)
        ? { ok: true, capability: { kind, agent: arg } }
        : invalid("agent must be a lowercase name");
    case "model":
      return BUDGET_RE.test(arg)
        ? { ok: true, capability: { kind, budget: Number(arg) } }
        : invalid("budget must be a decimal amount in USD");
    default:
      return invalid("unknown capability");
  }
}

export function validateExtCapabilities(
  capabilities: readonly string[],
): { ok: true; capabilities: string[] } | { ok: false; message: string } {
  const out: string[] = [];
  for (const capability of capabilities) {
    const parsed = parseExtCapability(capability);
    if (!parsed.ok) return parsed;
    if (!out.includes(capability)) out.push(capability);
  }
  return { ok: true, capabilities: out.sort() };
}

export function workspaceOwnerOf(workspace: string): string | null {
  return workspace.startsWith("user:") ? workspace.slice(5) : null;
}

export function actorMayGrant(
  workspace: string,
  actor: ExtGrantActor,
): boolean {
  if (workspace.startsWith("user:")) return workspace.slice(5) === actor.userId;
  if (workspace.startsWith("team:")) return actor.teamRole === "admin";
  return false;
}

export function actorMayRequest(
  workspace: string,
  actor: ExtGrantActor,
): boolean {
  if (workspace.startsWith("user:")) return workspace.slice(5) === actor.userId;
  if (workspace.startsWith("team:"))
    return actor.teamRole === "admin" || actor.teamRole === "member";
  return false;
}

function refuse(
  reason: ExtGrantRefusalReason,
  message: string,
): ExtGrantTransition {
  return { ok: false, reason, message };
}

function invalidTransition(
  state: ExtGrantState,
  event: ExtGrantEvent,
): ExtGrantTransition {
  return refuse(
    "invalid_transition",
    `Cannot ${event.type} an extension grant that is ${state.phase}`,
  );
}

function grantCapabilities(
  state: ExtGrantState,
  event: Extract<
    ExtGrantEvent,
    { type: "approve_grant" | "update_capabilities" }
  >,
  phase: ExtGrantPhase,
): ExtGrantTransition {
  if (!actorMayGrant(state.workspace, event.actor))
    return refuse(
      "not_authorized",
      state.workspace.startsWith("team:")
        ? "Only a team admin may grant extension capabilities in a team workspace"
        : "Only the workspace owner may grant extension capabilities",
    );
  if (!Array.isArray(event.capabilities))
    return refuse(
      "invalid_capability",
      `${event.type} needs the explicit list of capabilities to grant`,
    );
  const valid = validateExtCapabilities(event.capabilities);
  if (!valid.ok) return refuse("invalid_capability", valid.message);
  if (
    valid.capabilities.includes("host.unrestricted") &&
    !machineOwnerActs(event)
  )
    return refuse(
      "host_unrestricted_requires_machine_owner",
      "Missing capability: host.unrestricted can only be granted by the owner of the bound machine",
    );
  const machineId = event.machineId || state.machineId;
  const grantedByMachineOwner = event.machineId
    ? event.grantedByMachineOwner === true
    : state.grantedByMachineOwner === true;
  return {
    ok: true,
    state: {
      ...state,
      phase,
      capabilities: valid.capabilities,
      grantedBy: event.actor.userId,
      ...(machineId ? { machineId } : {}),
      ...(machineId ? { grantedByMachineOwner } : {}),
      updatedAt: event.now,
    },
  };
}

function machineOwnerActs(event: {
  machineId?: string;
  grantedByMachineOwner?: boolean;
}): boolean {
  return (
    typeof event.machineId === "string" &&
    event.machineId.length > 0 &&
    event.grantedByMachineOwner === true
  );
}

function resumeGrant(
  state: ExtGrantState,
  event: Extract<ExtGrantEvent, { type: "resume" }>,
): ExtGrantTransition {
  const resumed = authorityMove(state, event, {
    ...state,
    phase: "granted",
    updatedAt: event.now,
  });
  if (
    resumed.ok &&
    state.capabilities.includes("host.unrestricted") &&
    !(machineOwnerActs(event) && event.machineId === state.machineId)
  )
    return refuse(
      "host_unrestricted_requires_machine_owner",
      "Missing capability: host.unrestricted can only be resumed by the owner of the bound machine",
    );
  return resumed;
}

function requestInstall(
  state: ExtGrantState,
  event: Extract<ExtGrantEvent, { type: "request_install" }>,
): ExtGrantTransition {
  if (!actorMayRequest(state.workspace, event.actor))
    return refuse(
      "not_authorized",
      "Only a member of the workspace may request an extension install",
    );
  if (!VERSION_RANGE_RE.test(event.versionRange))
    return refuse(
      "invalid_version_range",
      `Invalid version range "${event.versionRange}"`,
    );
  const valid = validateExtCapabilities(event.capabilities);
  if (!valid.ok) return refuse("invalid_capability", valid.message);
  return {
    ok: true,
    state: {
      phase: "requested",
      extensionId: state.extensionId,
      versionRange: event.versionRange,
      workspace: state.workspace,
      capabilities: [],
      requestedCapabilities: valid.capabilities,
      grantedBy: null,
      requestedBy: event.actor.userId,
      updatedAt: event.now,
    },
  };
}

function authorityMove(
  state: ExtGrantState,
  event: ExtGrantEvent,
  next: ExtGrantState,
): ExtGrantTransition {
  if (!actorMayGrant(state.workspace, event.actor))
    return refuse(
      "not_authorized",
      state.workspace.startsWith("team:")
        ? `Only a team admin may ${event.type} an extension grant in a team workspace`
        : `Only the workspace owner may ${event.type} an extension grant`,
    );
  return { ok: true, state: next };
}

function cleared(state: ExtGrantState, now: number): ExtGrantState {
  return {
    ...initialExtGrant(state.extensionId, state.workspace),
    updatedAt: now,
  };
}

export function transitionExtGrant(
  state: ExtGrantState,
  event: ExtGrantEvent,
): ExtGrantTransition {
  switch (state.phase) {
    case "uninstalled":
      switch (event.type) {
        case "request_install":
          return requestInstall(state, event);
        case "approve_grant":
        case "update_capabilities":
        case "suspend":
        case "resume":
        case "revoke":
        case "uninstall":
          return invalidTransition(state, event);
      }
      break;
    case "requested":
      switch (event.type) {
        case "request_install":
          return requestInstall(state, event);
        case "approve_grant":
          return grantCapabilities(state, event, "granted");
        case "update_capabilities":
        case "suspend":
        case "resume":
          return invalidTransition(state, event);
        case "revoke":
          return authorityMove(state, event, {
            ...state,
            phase: "revoked",
            capabilities: [],
            updatedAt: event.now,
          });
        case "uninstall":
          return authorityMove(state, event, cleared(state, event.now));
      }
      break;
    case "granted":
      switch (event.type) {
        case "request_install":
        case "approve_grant":
        case "resume":
          return invalidTransition(state, event);
        case "update_capabilities":
          return grantCapabilities(state, event, "granted");
        case "suspend":
          return authorityMove(state, event, {
            ...state,
            phase: "suspended",
            updatedAt: event.now,
          });
        case "revoke":
          return authorityMove(state, event, {
            ...state,
            phase: "revoked",
            capabilities: [],
            updatedAt: event.now,
          });
        case "uninstall":
          return authorityMove(state, event, cleared(state, event.now));
      }
      break;
    case "suspended":
      switch (event.type) {
        case "request_install":
        case "approve_grant":
        case "suspend":
          return invalidTransition(state, event);
        case "update_capabilities":
          return grantCapabilities(state, event, "suspended");
        case "resume":
          return resumeGrant(state, event);
        case "revoke":
          return authorityMove(state, event, {
            ...state,
            phase: "revoked",
            capabilities: [],
            updatedAt: event.now,
          });
        case "uninstall":
          return authorityMove(state, event, cleared(state, event.now));
      }
      break;
    case "revoked":
      switch (event.type) {
        case "request_install":
          return requestInstall(state, event);
        case "approve_grant":
        case "update_capabilities":
        case "suspend":
        case "resume":
        case "revoke":
          return invalidTransition(state, event);
        case "uninstall":
          return authorityMove(state, event, cleared(state, event.now));
      }
      break;
  }
  return invalidTransition(state, event);
}

export type ExtCapabilityDenialReason =
  | "invalid_capability"
  | "grant_not_active"
  | "missing_capability"
  | "caller_lacks_access"
  | "machine_mismatch";

export type ExtCapabilityDecision =
  | { allowed: true; capability: string }
  | {
      allowed: false;
      capability: string;
      reason: ExtCapabilityDenialReason;
      message: string;
    };

type GrantView = Pick<
  ExtGrantState,
  "phase" | "capabilities" | "workspace" | "extensionId" | "machineId"
>;

function deny(
  capability: string,
  reason: ExtCapabilityDenialReason,
  detail: string,
): ExtCapabilityDecision {
  return {
    allowed: false,
    capability,
    reason,
    message: `Missing capability: ${capability} (${detail})`,
  };
}

function heldCovers(
  held: ParsedExtCapability,
  heldRaw: string,
  wanted: ParsedExtCapability,
  wantedRaw: string,
): boolean {
  if (held.kind === "model" && wanted.kind === "model")
    return wanted.budget <= held.budget;
  return heldRaw === wantedRaw;
}

export function checkExtCapability(
  grant: GrantView | null | undefined,
  capability: string,
  opts: { machineId?: string } = {},
): ExtCapabilityDecision {
  const parsed = parseExtCapability(capability);
  if (!parsed.ok) return deny(capability, "invalid_capability", parsed.message);
  if (!grant || grant.phase !== "granted")
    return deny(
      capability,
      "grant_not_active",
      `extension grant is ${grant?.phase ?? "uninstalled"}`,
    );
  const wanted = parsed.capability;
  const isHost = wanted.kind.startsWith("host.");
  const onBoundMachine =
    !!grant.machineId && opts.machineId === grant.machineId;
  if (
    (isHost && grant.machineId && !onBoundMachine) ||
    (wanted.kind === "host.unrestricted" && !onBoundMachine)
  )
    return deny(
      capability,
      "machine_mismatch",
      "host capabilities are bound to another machine",
    );
  for (const heldRaw of grant.capabilities) {
    const held = parseExtCapability(heldRaw);
    if (!held.ok) continue;
    if (heldCovers(held.capability, heldRaw, wanted, capability))
      return { allowed: true, capability };
    if (
      isHost &&
      held.capability.kind === "host.unrestricted" &&
      onBoundMachine
    )
      return { allowed: true, capability };
  }
  return deny(
    capability,
    "missing_capability",
    `not granted to ${grant.extensionId} in ${grant.workspace}`,
  );
}

export function authorizeExtensionCall(args: {
  grant: GrantView | null | undefined;
  capability: string;
  callerHasWorkspaceAccess: boolean;
  machineId?: string;
}): ExtCapabilityDecision {
  if (args.callerHasWorkspaceAccess !== true)
    return deny(
      args.capability,
      "caller_lacks_access",
      "the caller has no access to this workspace",
    );
  return checkExtCapability(args.grant, args.capability, {
    machineId: args.machineId,
  });
}
