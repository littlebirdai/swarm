import {
  describe,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { shellRequest } from "@codecast/policy/permissionRules";
import { internal } from "./_generated/api";
import { setupPolicyFixture } from "../test-helpers/approval-policy.testkit";
import {
  edgePromptFixture,
  installEdgePromptTestClock,
} from "../test-helpers/edge-prompt.testkit";
import {
  boot,
  leaseMs,
  machine,
  setupRunLease,
  start,
} from "../test-helpers/run-lease.testkit";

setDefaultTimeout(60_000);
installEdgePromptTestClock();

type Fixture = Awaited<ReturnType<typeof setupPolicyFixture>>;

function checker({ api, ids }: Fixture) {
  return (caller: Fixture["asOwner"], command: string) =>
    caller
      .query(api.permissionRules.check, {
        conversation_id: ids.teamConv,
        request: shellRequest(command),
      })
      .catch((error: Error) => ({ thrown: error.message }));
}

async function setTeam(f: Fixture, policy: Record<string, unknown>) {
  await f.asAdmin.mutation(f.api.approvalPolicy.setTeamPolicy, {
    team_id: f.ids.team,
    policy: policy as never,
  });
}

function pendingRow(f: Fixture, command: string) {
  return f.t.run((ctx) =>
    ctx.db.insert("pending_permissions", {
      conversation_id: f.ids.teamConv,
      session_id: "s-team",
      tool_name: "Bash",
      arguments_preview: command,
      status: "pending",
      created_at: Date.now(),
      owner_user_id: f.ids.owner,
      rule_request: shellRequest(command),
    } as never),
  );
}

function savedRules(f: Fixture) {
  return f.t.run(async (ctx) =>
    (await ctx.db.query("permission_rules").collect()).map(
      (rule) => `${rule.action}:${rule.permission}:${rule.pattern}`,
    ),
  );
}

describe("before: the server decision the machine asks for", () => {
  test("a denylisted command under always_allow is denied, an opaque one is asked, a plain one is allowed", async () => {
    const f = await setupPolicyFixture();
    const check = checker(f);
    await setTeam(f, {
      actions: { "*": { level: "always_allow", enforcement: "team" } },
      denylist: [{ permission: "bash", pattern: "rm -rf *", action: "deny" }],
    });
    expect(await check(f.asOwner, "rm -rf /tmp/x")).toMatchObject({
      action: "deny",
      reason: "rule",
      level: "always_allow",
    });
    expect(await check(f.asOwner, 'eval "$CMD"')).toEqual({
      action: "ask",
      level: "always_allow",
      source: "team",
    });
    expect(await check(f.asOwner, "bun test")).toEqual({
      action: "allow",
      level: "always_allow",
      source: "team",
    });
  });

  test("a per-action never beats a team star, and a machine-owner star loosens the team never", async () => {
    const f = await setupPolicyFixture();
    const check = checker(f);
    await setTeam(f, {
      actions: {
        bash: { level: "never", enforcement: "team" },
        "*": { level: "always_allow", enforcement: "team" },
      },
    });
    expect(await check(f.asOwner, "bun test")).toMatchObject({
      action: "deny",
      reason: "policy",
      level: "never",
      source: "team",
    });
    expect(
      await f.asOwner.query(f.api.permissionRules.check, {
        conversation_id: f.ids.teamConv,
        request: {
          permission: "read",
          patterns: ["/src/app/README.md"],
          always: ["/src/app/*"],
        },
      }),
    ).toEqual({ action: "allow", level: "always_allow", source: "team" });
    await f.asOwner.mutation(f.api.approvalPolicy.setDevicePolicy, {
      device_id: "mac-owner",
      policy: { actions: { "*": "always_allow" } },
    });
    expect(await check(f.asOwner, "bun test")).toEqual({
      action: "allow",
      level: "always_allow",
      source: "machine_owner",
    });
  });

  test("always_ask asks an attended session and denies an unattended one", async () => {
    const f = await setupPolicyFixture();
    const check = checker(f);
    await setTeam(f, {
      actions: { bash: { level: "always_ask", enforcement: "team" } },
    });
    expect(await check(f.asOwner, "bun test")).toEqual({
      action: "ask",
      level: "always_ask",
      source: "team",
    });
    await f.t.run((ctx) =>
      ctx.db.patch(f.ids.teamConv, { unattended: true } as never),
    );
    expect(await check(f.asOwner, "bun test")).toMatchObject({
      action: "deny",
      reason: "unattended",
      level: "always_ask",
    });
  });

  test("a lookup by a non-owner or without identity answers ask, and the level lookup answers agent_decides", async () => {
    const f = await setupPolicyFixture();
    const check = checker(f);
    await setTeam(f, {
      actions: { bash: { level: "never", enforcement: "team" } },
    });
    expect(await check(f.asHolder, "bun test")).toEqual({ action: "ask" });
    expect(await check(f.t as never, "bun test")).toEqual({ action: "ask" });
    expect(
      await f.t.query(f.api.approvalPolicy.resolveForConversation, {
        conversation_id: f.ids.teamConv,
        action_type: "bash",
      }),
    ).toEqual({ level: "agent_decides", source: "default" });
  });

  test("a policy change mid-session is live on the next lookup", async () => {
    const f = await setupPolicyFixture();
    const check = checker(f);
    await setTeam(f, {
      actions: { bash: { level: "always_allow", enforcement: "team" } },
    });
    expect(await check(f.asOwner, "bun test")).toMatchObject({
      action: "allow",
    });
    await setTeam(f, {
      actions: { bash: { level: "never", enforcement: "team" } },
    });
    expect(await check(f.asOwner, "bun test")).toMatchObject({
      action: "deny",
      level: "never",
    });
  });

  test("a saved allow in the team scope settles a team-enforced agent_decides, and one in the user scope is not read", async () => {
    const f = await setupPolicyFixture();
    const check = checker(f);
    await setTeam(f, {
      actions: { bash: { level: "agent_decides", enforcement: "team" } },
    });
    await f.asOwner.mutation(f.api.permissionRules.add, {
      project: "acme/app",
      scope: `user:${f.ids.owner}`,
      permission: "bash",
      pattern: "curl *",
      action: "allow",
    });
    expect(await check(f.asOwner, "curl https://example.com")).toEqual({
      action: "ask",
      level: "agent_decides",
      source: "team",
    });
    await f.asOwner.mutation(f.api.permissionRules.add, {
      project: "acme/app",
      scope: `team:${f.ids.team}`,
      permission: "bash",
      pattern: "curl *",
      action: "allow",
    });
    expect(await check(f.asOwner, "curl https://example.com")).toMatchObject({
      action: "allow",
      level: "agent_decides",
    });
  });

  test("a team member who is not an admin can save a team-scope allow rule", async () => {
    const f = await setupPolicyFixture();
    await f.asHolder.mutation(f.api.permissionRules.add, {
      project: "acme/app",
      scope: `team:${f.ids.team}`,
      permission: "bash",
      pattern: "git *",
      action: "allow",
    });
    expect(await savedRules(f)).toEqual(["allow:bash:git *"]);
  });
});

describe("before: answers on an unfenced card", () => {
  test("an allow after the policy tightened to never is accepted without a re-check", async () => {
    const f = await setupPolicyFixture();
    await setTeam(f, {
      actions: { bash: { level: "never", enforcement: "team" } },
    });
    const id = await pendingRow(f, "bun test");
    await f.asOwner.mutation(f.api.permissions.updatePermissionStatus, {
      permission_id: id,
      status: "approved",
    });
    expect(await f.t.run(async (ctx) => (await ctx.db.get(id))?.status)).toBe(
      "approved",
    );
  });

  test("a deny with remember saves no rule", async () => {
    const f = await setupPolicyFixture();
    const id = await pendingRow(f, "git push origin main");
    await f.asOwner.mutation(f.api.permissions.updatePermissionStatus, {
      permission_id: id,
      status: "denied",
      remember: true,
    });
    expect(await savedRules(f)).toEqual([]);
  });

  test("a second identical answer is accepted and its remember is dropped; a different one throws", async () => {
    const f = await setupPolicyFixture();
    const id = await pendingRow(f, "bun run lint");
    await f.asOwner.mutation(f.api.permissions.updatePermissionStatus, {
      permission_id: id,
      status: "approved",
    });
    expect(
      await f.asOwner.mutation(f.api.permissions.updatePermissionStatus, {
        permission_id: id,
        status: "approved",
        remember: true,
      }),
    ).toBe(id);
    expect(await savedRules(f)).toEqual([]);
    await expect(
      f.asOwner.mutation(f.api.permissions.updatePermissionStatus, {
        permission_id: id,
        status: "denied",
      }),
    ).rejects.toThrow("Permission already resolved");
  });

  test("an allow with remember approves an open sibling that the team denylist blocks", async () => {
    const f = await setupPolicyFixture();
    await setTeam(f, {
      actions: { bash: { level: "always_ask", enforcement: "team" } },
      denylist: [
        { permission: "bash", pattern: "git push --force *", action: "deny" },
      ],
    });
    const answered = await pendingRow(f, "git push origin main");
    const sibling = await pendingRow(f, "git push --force origin main");
    await f.asOwner.mutation(f.api.permissions.updatePermissionStatus, {
      permission_id: answered,
      status: "approved",
      remember: true,
    });
    expect(await savedRules(f)).toEqual(["allow:bash:git push *"]);
    expect(
      await f.t.run(async (ctx) => (await ctx.db.get(sibling))?.status),
    ).toBe("approved");
  });
});

describe("before: answers on a stopped session", () => {
  test("an allow on a card of a killed session is accepted", async () => {
    const f = await setupPolicyFixture();
    const id = await pendingRow(f, "bun test");
    await f.t.run((ctx) =>
      ctx.db.patch(f.ids.teamConv, { inbox_killed_at: start } as never),
    );
    expect(
      await f.asOwner.mutation(f.api.permissions.updatePermissionStatus, {
        permission_id: id,
        status: "approved",
      }),
    ).toBe(id);
  });

  test.failing(
    "after: an answer on a card of a killed session is refused",
    async () => {
      const f = await setupPolicyFixture();
      const id = await pendingRow(f, "bun test");
      await f.t.run((ctx) =>
        ctx.db.patch(f.ids.teamConv, { inbox_killed_at: start } as never),
      );
      await expect(
        f.asOwner.mutation(f.api.permissions.updatePermissionStatus, {
          permission_id: id,
          status: "approved",
        }),
      ).rejects.toThrow("STALE_OR_UNAUTHORIZED_PROMPT");
    },
  );
});

describe("before: a fenced answer and the run lease", () => {
  test("an answer queued before the lease lapses is finished and dropped by the next fetch", async () => {
    const f = await edgePromptFixture("permission");
    await f.answer({ behavior: "allow" });
    setSystemTime(new Date(start + leaseMs + 1));
    expect(await f.next()).toEqual({ v: 1, status: "empty" });
    const [row] = await f.rows();
    expect(row?.finished_at).toBeNumber();
  });

  const queueBeforeProjection = async () => {
    const f = await edgePromptFixture("permission");
    const [lease] = await f.t.run(({ db }) => db.query("run_leases").collect());
    await f.t.run(({ db }) =>
      db.insert("edge_prompt_answers", {
        conversation_id: f.conversation,
        owner_user_id: f.owner,
        actor_user_id: String(f.owner),
        device_id: machine,
        boot,
        run: 1,
        lease_id: lease!._id,
        turn_id: f.target.turn_id,
        prompt_id: "not-yet-projected",
        answer: { behavior: "allow" },
      }),
    );
    expect(await f.next()).toEqual({ v: 1, status: "empty" });
    return f;
  };

  test("an answer for a prompt not yet projected, under the same live lease, is finished and dropped", async () => {
    const f = await queueBeforeProjection();
    const row = (await f.rows()).find(
      (r) => r.prompt_id === "not-yet-projected",
    );
    expect(row?.finished_at).toBeNumber();
  });

  test.failing(
    "after: an answer for a prompt not yet projected stays pending while its lease and boot are live",
    async () => {
      const f = await queueBeforeProjection();
      const row = (await f.rows()).find(
        (r) => r.prompt_id === "not-yet-projected",
      );
      expect(row?.finished_at).toBeUndefined();
    },
  );
});

describe("before: answering a fenced card after its lease lapsed", () => {
  const lapsedCard = async () => {
    const f = await edgePromptFixture("permission");
    const card = await f.t.run(({ db }) =>
      db.insert("pending_permissions", {
        conversation_id: f.conversation,
        session_id: "fenced-session",
        fenced_prompt_id: f.target.prompt_id,
        fenced_prompt_turn_id: f.target.turn_id,
        tool_name: "Bash",
        arguments_preview: "rm -rf ./x",
        status: "pending",
        created_at: start,
        owner_user_id: f.owner,
      } as never),
    );
    setSystemTime(new Date(start + leaseMs + 1));
    const outcome = await f.answer({ behavior: "allow" }).then(
      () => "accepted" as const,
      () => "refused" as const,
    );
    return { f, card, outcome };
  };

  test("the answer is refused with a thrown error and the card stays pending", async () => {
    const { f, card, outcome } = await lapsedCard();
    expect(outcome).toBe("refused");
    expect(await f.t.run(async ({ db }) => (await db.get(card))?.status)).toBe(
      "pending",
    );
    expect(await f.rows()).toEqual([]);
  });

  test.failing(
    "after: the refused answer settles the card session_ended",
    async () => {
      const { f, card } = await lapsedCard();
      expect(
        await f.t.run(async ({ db }) => (await db.get(card))?.status),
      ).toBe("session_ended");
    },
  );
});

describe("before: a fenced run across a lease re-claim", () => {
  test("a second lease on the same ready binding keeps the epoch and the binding, so nothing activates again", async () => {
    const f = await setupRunLease();
    expect((await f.claim("first-claim")).status).toBe("granted");
    setSystemTime(new Date(start + leaseMs + 1));
    expect((await f.claim("second-claim")).status).toBe("granted");
    const state = await f.t.run(async ({ db }) => ({
      epoch: (await db.get(f.head))?.current_epoch,
      bindings: (await db.query("execution_bindings").collect()).map(
        (binding) => [binding.epoch, binding.state],
      ),
    }));
    expect(state).toEqual({ epoch: 1, bindings: [[1, "ready"]] });
  });
});

describe("before: a fenced card whose lease died while the device still beats", () => {
  const deadLeaseCard = async () => {
    const f = await edgePromptFixture("permission");
    const card = await f.t.run(({ db }) =>
      db.insert("pending_permissions", {
        conversation_id: f.conversation,
        session_id: "fenced-session",
        fenced_prompt_id: f.target.prompt_id,
        fenced_prompt_turn_id: f.target.turn_id,
        tool_name: "Bash",
        arguments_preview: "rm -rf ./x",
        status: "pending",
        created_at: start,
        owner_user_id: f.owner,
      } as never),
    );
    const later = start + 10 * 60_000;
    setSystemTime(new Date(later));
    await f.t.run(async ({ db }) => {
      await db.patch(f.owner, { last_heartbeat: later } as never);
      for (const device of await db.query("devices").collect())
        await db.patch(device._id, { last_seen: later });
    });
    await f.t.mutation(internal.permissions.expireOfflinePermissions, {});
    return { f, card };
  };

  test("the offline sweep leaves it pending", async () => {
    const { f, card } = await deadLeaseCard();
    expect(await f.t.run(async ({ db }) => (await db.get(card))?.status)).toBe(
      "pending",
    );
  });

  test.failing("after: the sweep settles it session_ended", async () => {
    const { f, card } = await deadLeaseCard();
    expect(await f.t.run(async ({ db }) => (await db.get(card))?.status)).toBe(
      "session_ended",
    );
  });
});

describe("before: an index range over an optional field", () => {
  test("lte on a field that is absent returns the rows without it, and gt(0) excludes them", async () => {
    const f = await setupPolicyFixture();
    const insert = (status: "pending" | "approved", resolved?: number) =>
      f.t.run((ctx) =>
        ctx.db.insert("pending_permissions", {
          conversation_id: f.ids.teamConv,
          session_id: "s-team",
          tool_name: "Bash",
          arguments_preview: status,
          status,
          created_at: start,
          owner_user_id: f.ids.owner,
          ...(resolved === undefined ? {} : { resolved_at: resolved }),
        } as never),
      );
    await insert("pending");
    await insert("approved", start);
    const read = (lowerBound: boolean) =>
      f.t.run(async (ctx) =>
        (
          await ctx.db
            .query("pending_permissions")
            .withIndex("by_owner_resolved", (q) => {
              const owner = q.eq("owner_user_id", f.ids.owner);
              return lowerBound
                ? owner.gt("resolved_at", 0).lte("resolved_at", start + 1)
                : owner.lte("resolved_at", start + 1);
            })
            .collect()
        ).map((row) => row.status),
      );
    expect(await read(false)).toEqual(["pending", "approved"]);
    expect(await read(true)).toEqual(["approved"]);
  });
});
