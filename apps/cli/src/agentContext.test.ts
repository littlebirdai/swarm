/**
 * The dump is only worth reading if it is the CLI. So the parity checks run
 * against the real binary: `swarm agent-context --json` is spawned once, with an
 * empty HOME, and everything below is asserted about what it printed.
 *
 * Three claims, each one a way the surface and its description drift apart. A
 * command registered without a description reaches an agent as a blank line, so
 * every path must carry a summary. A destructive-table entry that names no
 * command guards nothing, so every marked path must exist and be marked in the
 * dump. And a lazy group that failed to activate would serialize as its
 * placeholder — a real name with no subcommands — which is the one failure this
 * verb can produce that still looks like success, so each group's children are
 * compared against the group module's own registration. ct-49547.
 */

import { describe, expect, test } from "bun:test";
import { patchEnv } from "@swarm/test-helpers/patchEnv";
import { Command } from "commander";
import { COMMAND_GROUPS, type GroupDeps } from "./commandGroups.js";
import { activateGroup, registerGroupStubs } from "./commandGroupActivation.js";
import { DESTRUCTIVE_COMMANDS } from "./destructiveCommands.js";
import {
  buildAgentContext,
  formatAgentContextSummary,
} from "./agentContext.js";
import {
  PINNED_ENV,
  liveAgentContext,
} from "./test-helpers/agentContextLive.js";

const deps: GroupDeps = {
  getCliEndpoint: () => ({ siteUrl: "https://example.invalid", apiToken: "t" }),
  detectCurrentSessionId: () => null,
  resolveProjectId: async () => "p",
  flow: {
    cliPost: async () => null,
    callingSession: () => undefined,
    realCwd: () => process.cwd(),
    readWorkspace: async () => ({ kind: "personal" }),
    directoryTeam: async () => null,
    writeWorkspace: async () => ({ kind: "personal" }),
    requireFlows: async () => {},
  },
};

const context = liveAgentContext();
const byPath = new Map(context.commands.map((cmd) => [cmd.command, cmd]));

describe("the live command surface", () => {
  test("every registered command carries a summary", () => {
    const blank = context.commands
      .filter((cmd) => !cmd.summary.trim())
      .map((cmd) => cmd.command);
    expect(blank).toEqual([]);
  });

  test("every destructive table entry names a command, and the dump marks it", () => {
    const marked = new Set(
      context.commands
        .filter((cmd) => cmd.destructive)
        .map((cmd) => cmd.command),
    );
    const declared = DESTRUCTIVE_COMMANDS.map((cmd) => cmd.path.join(" "));
    expect(
      declared.filter((full) => !byPath.has(full)),
      "destructive paths that are not commands",
    ).toEqual([]);
    expect([...marked].sort()).toEqual([...declared].sort());
  });

  test("every lazy group is in the dump with the subcommands its module registers", async () => {
    for (const group of COMMAND_GROUPS) {
      const dumped = byPath.get(group.token);
      expect(
        dumped,
        `swarm ${group.token} is missing from the dump`,
      ).toBeDefined();
      expect(dumped!.aliases).toEqual([...(group.aliases ?? [])]);
      expect(dumped!.summary).toBe(group.description);
      expect(dumped!.hidden).toBe(group.hidden === true);

      // The group as its own module registers it — the answer the dump must
      // match. A placeholder would have no children at all.
      const program = new Command().name("swarm").description("parity");
      registerGroupStubs(program);
      const restoreEnv = patchEnv(PINNED_ENV);
      try {
        await activateGroup(program, group.token, deps);
      } finally {
        restoreEnv();
      }
      const real = program.commands.find((cmd) => cmd.name() === group.token)!;
      const children = real.commands
        .map((child) => `${group.token} ${child.name()}`)
        .sort();
      expect(
        dumped!.subcommands,
        `subcommands of swarm ${group.token}`,
      ).toEqual(children);
    }
  }, 120_000);

  test("runsBare tells a group that runs something for an unknown word from one that only answers", () => {
    // Bare `swarm sync` uploads conversations and `swarm hosts` lists through its
    // default `ls`; `swarm org` and `swarm task` answer a word they lack with
    // "unknown command". The dry run guard reads this to tell the two apart.
    expect(byPath.get("sync")?.runsBare).toBe(true);
    expect(byPath.get("hosts")?.runsBare).toBe(true);
    expect(byPath.get("send")?.runsBare).toBe(true);
    expect(byPath.get("org")?.runsBare).toBe(false);
    expect(byPath.get("task")?.runsBare).toBe(false);
  });

  test("a group's flags are the real ones, never the placeholder's stand-in", () => {
    const placeholders = context.commands
      .filter((cmd) => cmd.flags.some((flag) => flag.long === "--placeholder"))
      .map((cmd) => cmd.command);
    expect(placeholders).toEqual([]);
  });

  test("the live CLI reports a semantic version", () => {
    expect(context.version).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe("buildAgentContext", () => {
  function fixture(): Command {
    const program = new Command().name("swarm").version("9.9.9");
    const task = program.command("task").description("Work items");
    task
      .command("ls")
      .alias("list")
      .description("List work items")
      .option("-n, --limit <n>", "Max results", "50")
      .option("--json", "Output as JSON")
      .argument("[query]", "Filter text");
    task
      .command("drop", { hidden: true })
      .description("Drop a task")
      .argument("<ids...>", "Task ids");
    const sync = program
      .command("sync")
      .description("Sync")
      .action(() => {});
    sync.command("status").description("What differs");
    const hosts = program.command("hosts").description("Hosts");
    hosts.command("ls", { isDefault: true }).description("List hosts");
    return program;
  }

  test("flattens the tree, sorted, with a path and a runnable usage line", () => {
    const built = buildAgentContext(fixture(), "9.9.9");
    expect(built.commands.map((cmd) => cmd.command)).toEqual([
      "hosts",
      "hosts ls",
      "sync",
      "sync status",
      "task",
      "task drop",
      "task ls",
    ]);
    expect(built.schemaVersion).toBe(1);
    expect(built.commandCount).toBe(7);
    const ls = built.commands.find((cmd) => cmd.command === "task ls")!;
    expect(ls.path).toEqual(["task", "ls"]);
    expect(ls.aliases).toEqual(["list"]);
    expect(ls.usage).toBe("swarm task ls [options] [query]");
    expect(
      built.commands.find((cmd) => cmd.command === "task")!.subcommands,
    ).toEqual(["task drop", "task ls"]);
  });

  test("flags carry their type, their default and the globals", () => {
    const ls = buildAgentContext(fixture(), "9.9.9").commands.find(
      (cmd) => cmd.command === "task ls",
    )!;
    expect(ls.flags.find((flag) => flag.long === "--limit")).toEqual({
      flags: "-n, --limit <n>",
      description: "Max results",
      type: "value",
      long: "--limit",
      short: "-n",
      default: "50",
    });
    expect(ls.flags.find((flag) => flag.long === "--json")?.type).toBe(
      "boolean",
    );
    expect(
      ls.flags.filter((flag) => flag.global).map((flag) => flag.long),
    ).toEqual(["--version", "--help"]);
  });

  test("positional arguments keep whether they are required and variadic", () => {
    const drop = buildAgentContext(fixture(), "9.9.9").commands.find(
      (cmd) => cmd.command === "task drop",
    )!;
    expect(drop.args).toEqual([
      { name: "ids", required: true, variadic: true, description: "Task ids" },
    ]);
    expect(drop.hidden).toBe(true);
  });

  test("runsBare is the command's own action or a default subcommand", () => {
    const built = new Map(
      buildAgentContext(fixture(), "9.9.9").commands.map((cmd) => [
        cmd.command,
        cmd.runsBare,
      ]),
    );
    expect(Object.fromEntries(built)).toEqual({
      hosts: true,
      "hosts ls": false,
      sync: true,
      "sync status": false,
      task: false,
      "task drop": false,
      "task ls": false,
    });
  });

  test("the human summary reports the size and names the flag that prints it", () => {
    const summary = formatAgentContextSummary(
      buildAgentContext(fixture(), "9.9.9"),
    );
    expect(summary).toContain("7 commands");
    expect(summary).toContain("swarm agent-context --json");
  });
});
