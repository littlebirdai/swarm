import { describe, expect, test } from "bun:test";
import {
  EXT_GRANT_EVENT_TYPES,
  EXT_GRANT_PHASES,
  authorizeExtensionCall,
  checkExtCapability,
  initialExtGrant,
  parseExtCapability,
  transitionExtGrant,
  type ExtGrantActor,
  type ExtGrantEvent,
  type ExtGrantEventType,
  type ExtGrantPhase,
  type ExtGrantState,
} from "../src/ext-grants";

const OWNER: ExtGrantActor = { userId: "u1" };
const ADMIN: ExtGrantActor = { userId: "a1", teamRole: "admin" };
const MEMBER: ExtGrantActor = { userId: "m1", teamRole: "member" };
const PERSONAL = "user:u1";
const TEAM = "team:t1";
const NOW = 1_000;

function stateIn(phase: ExtGrantPhase, workspace = PERSONAL): ExtGrantState {
  const base = initialExtGrant("acme.board", workspace);
  if (phase === "uninstalled") return base;
  return {
    ...base,
    phase,
    versionRange: "^1.0.0",
    requestedCapabilities: ["read:ext.cards", "write:ext.cards"],
    requestedBy: "u1",
    capabilities:
      phase === "granted" || phase === "suspended"
        ? ["read:ext.cards", "write:ext.cards"]
        : [],
    grantedBy: phase === "granted" || phase === "suspended" ? "u1" : null,
    updatedAt: 10,
  };
}

function eventOf(
  type: ExtGrantEventType,
  actor: ExtGrantActor = OWNER,
): ExtGrantEvent {
  switch (type) {
    case "request_install":
      return {
        type,
        actor,
        versionRange: "^1.2.0",
        capabilities: ["read:ext.cards"],
        now: NOW,
      };
    case "approve_grant":
    case "update_capabilities":
      return { type, actor, capabilities: ["read:ext.cards"], now: NOW };
    default:
      return { type, actor, now: NOW };
  }
}

const EXPECTED: Record<
  ExtGrantPhase,
  Record<ExtGrantEventType, ExtGrantPhase | null>
> = {
  uninstalled: {
    request_install: "requested",
    approve_grant: null,
    update_capabilities: null,
    suspend: null,
    resume: null,
    revoke: null,
    uninstall: null,
  },
  requested: {
    request_install: "requested",
    approve_grant: "granted",
    update_capabilities: null,
    suspend: null,
    resume: null,
    revoke: "revoked",
    uninstall: "uninstalled",
  },
  granted: {
    request_install: null,
    approve_grant: null,
    update_capabilities: "granted",
    suspend: "suspended",
    resume: null,
    revoke: "revoked",
    uninstall: "uninstalled",
  },
  suspended: {
    request_install: null,
    approve_grant: null,
    update_capabilities: "suspended",
    suspend: null,
    resume: "granted",
    revoke: "revoked",
    uninstall: "uninstalled",
  },
  revoked: {
    request_install: "requested",
    approve_grant: null,
    update_capabilities: null,
    suspend: null,
    resume: null,
    revoke: null,
    uninstall: "uninstalled",
  },
};

describe("transitionExtGrant covers every phase and event", () => {
  const cells = EXT_GRANT_PHASES.flatMap((phase) =>
    EXT_GRANT_EVENT_TYPES.map((type) => [phase, type] as const),
  );

  test("the table has 35 cells", () => {
    expect(cells.length).toBe(35);
  });

  for (const [phase, type] of cells) {
    const expected = EXPECTED[phase][type];
    test(`${phase} + ${type} -> ${expected ?? "refused"}`, () => {
      const result = transitionExtGrant(stateIn(phase), eventOf(type));
      if (expected === null) {
        expect(result).toEqual({
          ok: false,
          reason: "invalid_transition",
          message: `Cannot ${type} an extension grant that is ${phase}`,
        });
        return;
      }
      if (!result.ok) throw new Error(result.message);
      expect(result.state.phase).toBe(expected);
      expect(result.state.updatedAt).toBe(NOW);
      expect(result.state.extensionId).toBe("acme.board");
      expect(result.state.workspace).toBe(PERSONAL);
      if (expected === "revoked" || expected === "uninstalled")
        expect(result.state.capabilities).toEqual([]);
      if (expected === "requested") {
        expect(result.state.capabilities).toEqual([]);
        expect(result.state.requestedCapabilities).toEqual(["read:ext.cards"]);
        expect(result.state.grantedBy).toBeNull();
      }
    });
  }
});

describe("grant authority", () => {
  test("the default state is uninstalled with no capabilities", () => {
    const s = initialExtGrant("x", PERSONAL);
    expect(s.phase).toBe("uninstalled");
    expect(s.capabilities).toEqual([]);
  });

  test("only the owner of a personal workspace may request or grant", () => {
    const other: ExtGrantActor = { userId: "u2" };
    const req = transitionExtGrant(
      stateIn("uninstalled"),
      eventOf("request_install", other),
    );
    expect(req.ok).toBe(false);
    expect(req.ok ? null : req.reason).toBe("not_authorized");
    for (const type of [
      "approve_grant",
      "revoke",
      "uninstall",
    ] as ExtGrantEventType[]) {
      const r = transitionExtGrant(stateIn("requested"), eventOf(type, other));
      expect(r.ok ? null : r.reason).toBe("not_authorized");
    }
    for (const type of [
      "update_capabilities",
      "suspend",
      "revoke",
      "uninstall",
    ] as ExtGrantEventType[]) {
      const r = transitionExtGrant(stateIn("granted"), eventOf(type, other));
      expect(r.ok ? null : r.reason).toBe("not_authorized");
    }
    const resume = transitionExtGrant(
      stateIn("suspended"),
      eventOf("resume", other),
    );
    expect(resume.ok ? null : resume.reason).toBe("not_authorized");
  });

  test("a team member may request but never approve, update, suspend, resume, revoke or uninstall", () => {
    const req = transitionExtGrant(
      stateIn("uninstalled", TEAM),
      eventOf("request_install", MEMBER),
    );
    expect(req.ok).toBe(true);
    const cases: Array<[ExtGrantPhase, ExtGrantEventType]> = [
      ["requested", "approve_grant"],
      ["requested", "revoke"],
      ["requested", "uninstall"],
      ["granted", "update_capabilities"],
      ["granted", "suspend"],
      ["granted", "revoke"],
      ["granted", "uninstall"],
      ["suspended", "resume"],
      ["suspended", "update_capabilities"],
      ["revoked", "uninstall"],
    ];
    for (const [phase, type] of cases) {
      const r = transitionExtGrant(stateIn(phase, TEAM), eventOf(type, MEMBER));
      expect(r.ok ? null : r.reason).toBe("not_authorized");
    }
    const approve = transitionExtGrant(
      stateIn("requested", TEAM),
      eventOf("approve_grant", ADMIN),
    );
    expect(approve.ok && approve.state.grantedBy).toBe("a1");
  });

  test("an actor with no team role may not request in a team workspace", () => {
    const r = transitionExtGrant(
      stateIn("uninstalled", TEAM),
      eventOf("request_install", { userId: "x" }),
    );
    expect(r.ok ? null : r.reason).toBe("not_authorized");
  });

  test("an unknown workspace key grants nothing", () => {
    const r = transitionExtGrant(
      stateIn("uninstalled", "restricted:r1"),
      eventOf("request_install", ADMIN),
    );
    expect(r.ok ? null : r.reason).toBe("not_authorized");
  });

  test("approve without an explicit capability list is refused", () => {
    const r = transitionExtGrant(stateIn("requested"), {
      type: "approve_grant",
      actor: OWNER,
      now: NOW,
    } as unknown as ExtGrantEvent);
    expect(r.ok ? null : r.reason).toBe("invalid_capability");
  });

  test("approve grants the explicit list even after a new request replaced the requested list", () => {
    const rerequested = transitionExtGrant(stateIn("requested", TEAM), {
      type: "request_install",
      actor: MEMBER,
      versionRange: "^1",
      capabilities: ["sessions.start"],
      now: NOW,
    });
    if (!rerequested.ok) throw new Error(rerequested.message);
    const r = transitionExtGrant(rerequested.state, {
      type: "approve_grant",
      actor: ADMIN,
      capabilities: ["read:ext.cards"],
      now: NOW,
    });
    expect(r.ok && r.state.capabilities).toEqual(["read:ext.cards"]);
  });

  test("a revoked grant cannot resume and must be requested again", () => {
    const revoked = transitionExtGrant(stateIn("granted"), eventOf("revoke"));
    if (!revoked.ok) throw new Error(revoked.message);
    expect(transitionExtGrant(revoked.state, eventOf("resume")).ok).toBe(false);
    expect(
      transitionExtGrant(revoked.state, eventOf("update_capabilities")).ok,
    ).toBe(false);
    const again = transitionExtGrant(revoked.state, eventOf("request_install"));
    expect(again.ok && again.state.phase).toBe("requested");
    expect(again.ok && again.state.capabilities).toEqual([]);
  });

  test("a bad version range or capability refuses the request", () => {
    const r1 = transitionExtGrant(stateIn("uninstalled"), {
      type: "request_install",
      actor: OWNER,
      versionRange: "$(rm)",
      capabilities: [],
      now: NOW,
    });
    expect(r1.ok ? null : r1.reason).toBe("invalid_version_range");
    const r2 = transitionExtGrant(stateIn("uninstalled"), {
      type: "request_install",
      actor: OWNER,
      versionRange: "^1",
      capabilities: ["read:*"],
      now: NOW,
    });
    expect(r2.ok ? null : r2.reason).toBe("invalid_capability");
  });
});

describe("host.unrestricted", () => {
  const ask = (extra: {
    machineId?: string;
    grantedByMachineOwner?: boolean;
  }) =>
    transitionExtGrant(stateIn("requested", TEAM), {
      type: "approve_grant",
      actor: ADMIN,
      capabilities: ["host.unrestricted"],
      now: NOW,
      ...extra,
    });

  test("is refused without a bound machine", () => {
    const r = ask({ grantedByMachineOwner: true });
    expect(r.ok ? null : r.reason).toBe(
      "host_unrestricted_requires_machine_owner",
    );
    expect(r.ok ? "" : r.message).toContain(
      "Missing capability: host.unrestricted",
    );
  });

  test("is refused when a team admin is not the machine owner", () => {
    const r = ask({ machineId: "mac-1", grantedByMachineOwner: false });
    expect(r.ok ? null : r.reason).toBe(
      "host_unrestricted_requires_machine_owner",
    );
  });

  test("is granted by the machine owner with a bound machine", () => {
    const r = ask({ machineId: "mac-1", grantedByMachineOwner: true });
    expect(r.ok && r.state.machineId).toBe("mac-1");
    expect(r.ok && r.state.grantedByMachineOwner).toBe(true);
  });

  test("rebinding to a new machine without ownership is refused on update", () => {
    const granted = ask({ machineId: "mac-1", grantedByMachineOwner: true });
    if (!granted.ok) throw new Error(granted.message);
    const r = transitionExtGrant(granted.state, {
      type: "update_capabilities",
      actor: ADMIN,
      capabilities: ["host.unrestricted"],
      machineId: "mac-2",
      now: NOW,
    });
    expect(r.ok ? null : r.reason).toBe(
      "host_unrestricted_requires_machine_owner",
    );
  });
});

describe("capability grammar", () => {
  const valid = [
    "read:tasks",
    "read:ext.cards",
    "write:ext.cards",
    "events:task.created",
    "net:https://api.example.com",
    "net:http://localhost:8080",
    "secret:GITHUB_TOKEN",
    "sessions.send",
    "sessions.start",
    "host.fs:/Users/me/src",
    "host.fs:~/notes",
    "host.exec:git",
    "host.exec:/usr/bin/git",
    "host.net:https://internal.example.com",
    "host.unrestricted",
    "provider:claude",
    "model:5",
    "model:12.50",
  ];
  const invalid = [
    "",
    "*",
    "read:*",
    "net:*",
    "write:ext.*",
    "net:https://*.example.com",
    "read:",
    "read:Tasks",
    "net:https://api.example.com/path",
    "net:ftp://example.com",
    "net:https://user:pw@example.com",
    "secret:1abc",
    "host.fs:relative/path",
    "host.fs:/a/../etc",
    "host.fs:/",
    "host.fs:~/",
    "host.fs:/a\\b",
    "host.fs:/a\nb",
    "host.fs:/a\u0007b",
    "host.exec:rm -rf /",
    "provider:Claude",
    "model:-1",
    "model:cheap",
    "sessions",
    "sessions.send:x",
    "admin",
    "fs:/tmp",
  ];
  for (const cap of valid)
    test(`accepts ${cap}`, () => expect(parseExtCapability(cap).ok).toBe(true));
  for (const cap of invalid)
    test(`rejects ${JSON.stringify(cap)}`, () =>
      expect(parseExtCapability(cap).ok).toBe(false));
});

describe("checkExtCapability", () => {
  const granted = {
    phase: "granted" as const,
    extensionId: "acme.board",
    workspace: TEAM,
    capabilities: ["read:ext.cards", "model:10", "host.fs:/srv"],
  };

  test("only the granted phase serves calls", () => {
    for (const phase of EXT_GRANT_PHASES) {
      const d = checkExtCapability({ ...granted, phase }, "read:ext.cards");
      if (phase === "granted") {
        expect(d.allowed).toBe(true);
        continue;
      }
      expect(d.allowed).toBe(false);
      expect(d.allowed ? null : d.reason).toBe("grant_not_active");
      expect(d.allowed ? "" : d.message).toStartWith(
        "Missing capability: read:ext.cards",
      );
    }
    const none = checkExtCapability(null, "read:ext.cards");
    expect(none.allowed ? null : none.reason).toBe("grant_not_active");
  });

  test("a missing capability is named in the refusal", () => {
    const d = checkExtCapability(granted, "write:ext.cards");
    expect(d).toMatchObject({
      allowed: false,
      reason: "missing_capability",
    });
    expect(d.allowed ? "" : d.message).toStartWith(
      "Missing capability: write:ext.cards",
    );
  });

  test("a wildcard request is never satisfied", () => {
    const d = checkExtCapability(
      { ...granted, capabilities: ["read:*", "read:ext.cards"] },
      "read:*",
    );
    expect(d.allowed ? null : d.reason).toBe("invalid_capability");
    const viaHeld = checkExtCapability(
      { ...granted, capabilities: ["read:*"] },
      "read:ext.cards",
    );
    expect(viaHeld.allowed).toBe(false);
  });

  test("a model budget covers smaller spends only", () => {
    expect(checkExtCapability(granted, "model:10").allowed).toBe(true);
    expect(checkExtCapability(granted, "model:2.5").allowed).toBe(true);
    expect(checkExtCapability(granted, "model:10.01").allowed).toBe(false);
  });

  test("host capabilities bound to a machine are refused elsewhere", () => {
    const bound = { ...granted, machineId: "mac-1" };
    expect(
      checkExtCapability(bound, "host.fs:/srv", { machineId: "mac-1" }).allowed,
    ).toBe(true);
    const d = checkExtCapability(bound, "host.fs:/srv", { machineId: "mac-2" });
    expect(d.allowed ? null : d.reason).toBe("machine_mismatch");
  });

  test("host.unrestricted covers host capabilities on its own machine only", () => {
    const bound = {
      ...granted,
      capabilities: ["host.unrestricted"],
      machineId: "mac-1",
    };
    expect(
      checkExtCapability(bound, "host.exec:git", { machineId: "mac-1" })
        .allowed,
    ).toBe(true);
    expect(checkExtCapability(bound, "host.exec:git").allowed).toBe(false);
    expect(
      checkExtCapability(bound, "read:ext.cards", { machineId: "mac-1" })
        .allowed,
    ).toBe(false);
  });
});

describe("host.unrestricted bypasses stay closed", () => {
  const BOUND: ExtGrantState = {
    ...stateIn("granted", TEAM),
    capabilities: ["host.unrestricted"],
    machineId: "mac-a",
    grantedByMachineOwner: true,
    grantedBy: "a1",
  };
  const ADMIN_B: ExtGrantActor = { userId: "b1", teamRole: "admin" };

  test("an update by another admin does not inherit the earlier machine owner flag", () => {
    const r = transitionExtGrant(BOUND, {
      type: "update_capabilities",
      actor: ADMIN_B,
      capabilities: ["host.unrestricted", "sessions.send"],
      now: NOW,
    });
    expect(r.ok ? null : r.reason).toBe(
      "host_unrestricted_requires_machine_owner",
    );
    const named = transitionExtGrant(BOUND, {
      type: "update_capabilities",
      actor: ADMIN_B,
      capabilities: ["host.unrestricted"],
      machineId: "mac-a",
      grantedByMachineOwner: false,
      now: NOW,
    });
    expect(named.ok).toBe(false);
  });

  test("resume of a suspended host.unrestricted grant needs the owner of the bound machine", () => {
    const suspended = { ...BOUND, phase: "suspended" as const };
    const byB = transitionExtGrant(suspended, {
      type: "resume",
      actor: ADMIN_B,
      now: NOW,
    });
    expect(byB.ok ? null : byB.reason).toBe(
      "host_unrestricted_requires_machine_owner",
    );
    const otherMachine = transitionExtGrant(suspended, {
      type: "resume",
      actor: ADMIN_B,
      machineId: "mac-b",
      grantedByMachineOwner: true,
      now: NOW,
    });
    expect(otherMachine.ok).toBe(false);
    const byOwner = transitionExtGrant(suspended, {
      type: "resume",
      actor: ADMIN,
      machineId: "mac-a",
      grantedByMachineOwner: true,
      now: NOW,
    });
    expect(byOwner.ok && byOwner.state.phase).toBe("granted");
    const member = transitionExtGrant(suspended, {
      type: "resume",
      actor: MEMBER,
      machineId: "mac-a",
      grantedByMachineOwner: true,
      now: NOW,
    });
    expect(member.ok ? null : member.reason).toBe("not_authorized");
  });

  test("an unbound host.unrestricted grant never serves a call", () => {
    const unbound = {
      phase: "granted" as const,
      extensionId: "acme.board",
      workspace: TEAM,
      capabilities: ["host.unrestricted"],
    };
    const d = checkExtCapability(unbound, "host.unrestricted");
    expect(d.allowed ? null : d.reason).toBe("machine_mismatch");
    expect(
      checkExtCapability(unbound, "host.unrestricted", { machineId: "x" })
        .allowed,
    ).toBe(false);
    expect(checkExtCapability(unbound, "host.exec:git").allowed).toBe(false);
    expect(
      checkExtCapability(
        { ...unbound, machineId: "mac-a" },
        "host.unrestricted",
        { machineId: "mac-a" },
      ).allowed,
    ).toBe(true);
  });
});

describe("authorizeExtensionCall", () => {
  const grant = {
    phase: "granted" as const,
    extensionId: "acme.board",
    workspace: TEAM,
    capabilities: ["read:ext.cards"],
  };

  test("refuses when the caller lacks workspace access even if the grant holds the capability", () => {
    const d = authorizeExtensionCall({
      grant,
      capability: "read:ext.cards",
      callerHasWorkspaceAccess: false,
    });
    expect(d.allowed ? null : d.reason).toBe("caller_lacks_access");
    expect(d.allowed ? "" : d.message).toStartWith(
      "Missing capability: read:ext.cards",
    );
  });

  test("allows when both the caller and the grant hold access", () => {
    expect(
      authorizeExtensionCall({
        grant,
        capability: "read:ext.cards",
        callerHasWorkspaceAccess: true,
      }).allowed,
    ).toBe(true);
  });
});
