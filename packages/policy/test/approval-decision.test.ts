import { expect, test } from "bun:test";
import {
  codexApprovalLaunchFacts,
  decideApproval,
  type ApprovalAspect,
  type ApprovalDecision,
} from "../src/approval-decision";
import {
  collectApprovalRulesForAction,
  resolveApprovalLevel,
  type ApprovalLayers,
  type ApprovalLevel,
  type ResolvedApprovalLevel,
} from "../src/approval-policy";
import type { PermissionRule } from "../src/permissionRules";

const owner = (level: ApprovalLevel, key = "bash") => ({
  actions: { [key]: level },
});
const team = (
  level: ApprovalLevel,
  enforcement: "team" | "user",
  key = "bash",
) => ({
  actions: { [key]: { level, enforcement } },
});

const precedence: [
  string,
  ApprovalLayers,
  ApprovalLevel,
  ResolvedApprovalLevel["source"],
  string?,
][] = [
  [
    "P1",
    { machineOwner: owner("always_allow"), user: owner("never") },
    "always_allow",
    "machine_owner",
  ],
  [
    "P2",
    { machineOwner: owner("always_allow"), team: team("always_ask", "team") },
    "always_ask",
    "team",
  ],
  [
    "P3",
    { machineOwner: owner("always_allow"), team: team("never", "user") },
    "always_allow",
    "machine_owner",
  ],
  [
    "P4",
    { team: team("never", "team"), user: owner("always_allow") },
    "never",
    "team",
  ],
  [
    "P5",
    { team: team("never", "user"), user: owner("always_ask") },
    "always_ask",
    "user",
  ],
  ["P6", { team: team("always_ask", "user") }, "always_ask", "team_default"],
  ["P7", { user: owner("always_ask") }, "always_ask", "user"],
  ["P8", {}, "agent_decides", "default"],
  [
    "P9",
    { machineOwner: owner("always_allow", "*"), team: team("never", "team") },
    "never",
    "team",
  ],
  [
    "P10",
    { machineOwner: owner("always_allow", "*"), user: owner("always_ask") },
    "always_allow",
    "machine_owner",
  ],
  [
    "P11",
    {
      team: {
        actions: {
          ...team("never", "team", "*").actions,
          ...team("always_allow", "user").actions,
        },
      },
    },
    "always_allow",
    "team_default",
  ],
  [
    "P12",
    { machineOwner: owner("never"), team: team("always_allow", "team", "*") },
    "never",
    "machine_owner",
  ],
  [
    "P13",
    { user: { actions: { mcp__github: "never", mcp: "always_allow" } } },
    "never",
    "user",
    "mcp__github__search",
  ],
  [
    "P16",
    {
      machineOwner: owner("always_allow"),
      team: team("agent_decides", "team"),
    },
    "agent_decides",
    "team",
  ],
  [
    "P17",
    { machineOwner: owner("always_ask"), team: team("agent_decides", "team") },
    "always_ask",
    "machine_owner",
  ],
];

for (const [id, layers, level, source, key = "bash"] of precedence) {
  test(id, () =>
    expect(resolveApprovalLevel(key, layers)).toEqual({ level, source }),
  );
}

const allow: PermissionRule = {
  permission: "bash",
  pattern: "git *",
  action: "allow",
};
const deny: PermissionRule = {
  permission: "bash",
  pattern: "git push *",
  action: "deny",
};

for (const [id, enforced] of [
  ["P14", false],
  ["P15", true],
] as const) {
  test(id, () => {
    const saved = [{ ...allow, pattern: "git status" }, deny];
    const user = {
      ...owner("always_ask"),
      allowlist: [{ ...allow, pattern: "git log" }] as const,
    };
    const machineOwner = {
      ...owner("always_ask"),
      allowlist: [{ ...allow, pattern: "git diff" }] as const,
    };
    const teamPolicy = {
      ...team("agent_decides", enforced ? "team" : "user"),
      allowlist: [{ ...allow, action: "allow" as const }],
    };
    expect(
      collectApprovalRulesForAction("bash", {
        team: teamPolicy,
        user: {
          ...user,
          allowlist: user.allowlist.map((rule) => ({
            ...rule,
            action: "allow",
          })),
        },
        machineOwner: {
          ...machineOwner,
          allowlist: machineOwner.allowlist.map((rule) => ({
            ...rule,
            action: "allow",
          })),
        },
        saved,
      }).map((rule) => rule.pattern),
    ).toEqual(
      enforced
        ? ["git *", "git push *"]
        : ["git *", "git status", "git push *", "git diff", "git log"],
    );
  });
}

const outcomes: [
  string,
  ApprovalAspect["class"],
  readonly PermissionRule[],
  string,
  ...ApprovalDecision["outcome"][],
][] = [
  ["D1", "plain", [deny], "git push", "deny", "deny", "deny", "deny"],
  ["D2", "plain", [allow], "git status", "allow", "allow", "allow", "deny"],
  ["D3", "plain", [], "git status", "allow", "defer", "ask", "deny"],
  ["D4", "opaque", [deny], "eval \$input", "deny", "deny", "deny", "deny"],
  ["D5", "opaque", [allow], "git \$input", "allow", "defer", "ask", "deny"],
  ["D6", "protected", [allow], "git status", "ask", "ask", "ask", "deny"],
  ["D7", "inert", [], "*", "allow", "allow", "allow", "deny"],
  ["D8", "question", [deny], "git push", "ask", "ask", "ask", "ask"],
  ["D9", "unclassified", [allow], "git status", "deny", "deny", "deny", "deny"],
];

const levels: ApprovalLevel[] = [
  "always_allow",
  "agent_decides",
  "always_ask",
  "never",
];

for (const [id, requestClass, saved, pattern, ...expected] of outcomes) {
  for (const [index, level] of levels.entries()) {
    test(`${id} ${level}`, () => {
      expect(
        decideApproval(
          [
            {
              class: requestClass,
              permission: "bash",
              patterns: [pattern],
              always: [],
            },
          ],
          { saved, user: owner(level) },
          "pre_check",
        ).outcome,
      ).toBe(expected[index]!);
    });
  }
}

test("D1 uses the team floor before personal rules", () => {
  expect(
    decideApproval(
      [
        {
          class: "opaque",
          permission: "bash",
          patterns: ["eval 'git push'"],
          always: [],
        },
      ],
      {
        team: {
          ...team("always_allow", "user"),
          denylist: [{ ...deny, action: "deny" }],
        },
      },
      "pre_check",
    ),
  ).toEqual({ outcome: "deny", reason: "floor" });
});

test("D7 does not apply a wildcard level or denylist to inert tools", () => {
  expect(
    decideApproval(
      [
        {
          class: "inert",
          permission: "todowrite",
          patterns: ["*"],
          always: [],
        },
      ],
      {
        team: {
          ...team("never", "team", "*"),
          denylist: [{ permission: "*", pattern: "*", action: "deny" }],
        },
      },
      "pre_check",
    ),
  ).toEqual({ outcome: "allow", reason: "policy" });
});

test("DF1 asks when Claude defers and the provider asks", () => {
  expect(
    decideApproval(
      [
        {
          class: "plain",
          permission: "bash",
          patterns: ["git diff"],
          always: [],
        },
      ],
      {},
      "provider_asked",
    ),
  ).toEqual({ outcome: "ask", reason: "provider_asked" });
});

test("a denial on a second aspect overrides an ask on the first", () => {
  expect(
    decideApproval(
      [
        {
          class: "plain",
          permission: "bash",
          patterns: ["curl example.com"],
          always: [],
        },
        {
          class: "plain",
          permission: "network",
          patterns: ["example.com"],
          always: [],
        },
      ],
      { user: { actions: { bash: "always_ask", network: "never" } } },
      "pre_check",
    ),
  ).toEqual({ outcome: "deny", reason: "policy" });
});

test.each([
  ["agent", "multi_agent", false],
  ["image", "view_image", false],
  ["mcp__search", "mcp_enabled", ["notes"]],
] as const)(
  "LX3 switches off %s when its policy is never",
  (action, field, expected) => {
    const launch = codexApprovalLaunchFacts(["search", "notes"], {
      user: owner("never", action),
    });
    expect(launch[field]).toEqual(expected === false ? false : [...expected]);
  },
);

test("LX3 disables Codex sub-agents when a saved deny rule applies", () => {
  expect(
    codexApprovalLaunchFacts([], {
      saved: [{ action: "deny", permission: "agent", pattern: "worker" }],
    }),
  ).toMatchObject({ multi_agent: false, view_image: true });
});
