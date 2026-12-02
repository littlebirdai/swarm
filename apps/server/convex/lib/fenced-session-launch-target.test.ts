import { describe, expect, test } from "bun:test";
import { DEVICE_ONLINE_MS } from "../deviceRouting";
import {
  OWNED_LAUNCH_FAILURE_PREFIX,
  launchTarget,
} from "./fenced-session-launch.state";

const NOW = 10 * DEVICE_ONLINE_MS;

type Boot = Parameters<typeof launchTarget>[2];

function bootOwning(agents: string[]): Boot {
  return {
    daemon_boot_id: "boot-1",
    agent_statuses: agents.map((agent) => ({ agent, status: "owned" })),
  } as unknown as Boot;
}

function device(fields: Record<string, unknown> = {}) {
  return {
    device_id: "machine-1",
    label: "Studio",
    last_seen: NOW,
    ...fields,
  };
}

describe("launchTarget", () => {
  test("an agent without an owned runtime fails with the owned launch prefix", () => {
    expect(launchTarget(device(), "opencode", bootOwning([]), NOW)).toEqual({
      kind: "fail",
      message: `${OWNED_LAUNCH_FAILURE_PREFIX}opencode cannot run as an owned session on Studio`,
    });
  });

  test.each([
    ["a cloud host", { is_remote: true, platform: "windows" }],
    ["a reserved machine", { reserved_for: "release builds" }],
    ["a host that wakes on use", { is_remote: true, platform: "linux" }],
  ])("%s enrolls on the owned rail", (_name, fields) => {
    expect(
      launchTarget(device(fields), "claude", bootOwning(["claude"]), NOW),
    ).toEqual({ kind: "owned", daemonBootId: "boot-1" });
  });

  test("a host that wakes on use enrolls while it sleeps", () => {
    const asleep = device({ is_remote: true, platform: "linux", last_seen: 0 });
    expect(launchTarget(asleep, "codex", bootOwning(["codex"]), NOW)).toEqual({
      kind: "owned",
      daemonBootId: "boot-1",
    });
  });

  test("a sleeping machine that cannot be woken fails as offline", () => {
    expect(
      launchTarget(
        device({ last_seen: 0 }),
        "codex",
        bootOwning(["codex"]),
        NOW,
      ),
    ).toEqual({ kind: "fail", message: "Studio is offline" });
  });

  test("no combination of agent and machine yields a legacy launch", () => {
    const machines = [
      device(),
      device({ is_remote: true }),
      device({ is_remote: true, platform: "darwin", last_seen: 0 }),
      device({ reserved_for: "ci" }),
      device({ last_seen: 0 }),
    ];
    const agents = ["claude", "codex", "grok", "opencode", "cursor"];
    const boots = [null, bootOwning([]), bootOwning(agents)];
    for (const machine of [null, ...machines])
      for (const agent of agents)
        for (const boot of boots)
          expect(["fail", "owned"]).toContain(
            launchTarget(machine, agent, boot, NOW).kind,
          );
  });
});
