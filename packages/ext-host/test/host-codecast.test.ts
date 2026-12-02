import { expect, test } from "bun:test";
import { startExtHost, type HostCodecastCall } from "../src/index";
import { grant, MACHINE, publicLookup, SLOW } from "./host-fixtures";

const SOURCE = `
extension.handle("publish", async (ctx, p) => {
  ctx.log("publishing " + p.key);
  return await ctx.codecast.call("publish", { key: p.key, value: p.value });
});
`;

const LIMITS = {
  heartbeatIntervalMs: 50,
  heartbeatTimeoutMs: 1_000,
  stopGraceMs: 200,
};

test(
  "a codecast call is refused when the machine has no codecast adapter",
  async () => {
    const host = startExtHost({
      machineId: MACHINE,
      adapters: { lookup: publicLookup },
      limits: LIMITS,
    });
    try {
      await host.install({ id: "bare", source: SOURCE, grant: grant([]) });
      await host.start("bare");
      await expect(
        host.invoke("bare", "publish", { key: "k", value: 1 }),
      ).rejects.toThrow("No codecast adapter on this machine");
    } finally {
      await host.close();
    }
  },
  SLOW,
);

test(
  "a codecast call reaches the adapter with the calling extension and its grant, and logs reach onLog",
  async () => {
    const seen: HostCodecastCall[] = [];
    const logs: string[] = [];
    const host = startExtHost({
      machineId: MACHINE,
      adapters: {
        lookup: publicLookup,
        codecast: async (call) => {
          seen.push(call);
          return { stored: call.args };
        },
      },
      limits: LIMITS,
      onLog: (id, text) => logs.push(`${id}:${text}`),
    });
    try {
      await host.install({
        id: "board",
        source: SOURCE,
        grant: grant(["events:session.state"]),
      });
      await host.start("board");
      expect(
        await host.invoke("board", "publish", { key: "count", value: 3 }),
      ).toEqual({ stored: { key: "count", value: 3 } });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        extensionId: "board",
        machineId: MACHINE,
        method: "publish",
        grant: { capabilities: ["events:session.state"] },
      });
      expect(logs).toContain("board:publishing count");
    } finally {
      await host.close();
    }
  },
  SLOW,
);
