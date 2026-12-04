import { describe, expect, test } from "bun:test";
import { SharedTreeLedger, migrateRow } from "./runner.js";
import { row, world } from "./runner.testkit.js";

describe("migrateRow — the checks before a move to the cloud", () => {
  test("a rehearsal that finds the transfer would fail refuses the move before the session is stopped", async () => {
    const w = world({
      statuses: ["idle"],
      rehearsalBlockers: [
        "this folder and the host checkout both changed a.ts; nothing was moved",
      ],
    });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(out.detail).toContain("both changed a.ts");
    expect(out.detail).toContain("left running here");
    expect(
      w.calls.some((c) => c[0] === "quiesce" || c[0] === "transferToCloud"),
    ).toBe(false);
  });

  test("a move whose file check cannot run stops before the session is stopped and asks the person", async () => {
    const w = world({
      statuses: ["idle"],
      rehearsalError: "ssh: connect to host timed out",
    });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(out.detail).toContain("file check before the move could not run");
    expect(out.detail).toContain("ssh: connect to host timed out");
    expect(out.detail).toContain("left running here");
    expect(out.detail).toContain("try the move again");
    expect(out.detail).not.toContain("reachable");
    expect(
      w.calls.some((c) => c[0] === "quiesce" || c[0] === "transferToCloud"),
    ).toBe(false);
  });

  test("the row's paths to bring reach the rehearsal and the transfer, and what is still missing reaches the notice", async () => {
    const w = world({
      statuses: ["idle"],
      rehearsalMissing: ["/Users/me/.data"],
    });
    const out = await migrateRow(
      w.io,
      w.batch,
      row({ bring_paths: ["/Users/me/src/other"] }),
      new SharedTreeLedger(),
    );
    expect(out.outcome).toBe("done");
    expect(w.calls.find((c) => c[0] === "rehearse")).toEqual([
      "rehearse",
      ["/Users/me/src/other"],
    ]);
    expect(w.calls.find((c) => c[0] === "bring")).toEqual([
      "bring",
      ["/Users/me/src/other"],
    ]);
    expect(w.calls.find((c) => c[0] === "noticeMissing")).toEqual([
      "noticeMissing",
      ["/Users/me/.data"],
    ]);
  });

  test("a host with no Claude login is refused before the session is stopped", async () => {
    const w = world({
      statuses: ["idle"],
      hostLoginGap:
        "this machine has none to give it: logged-out stub (empty tokens)",
    });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(out.detail).toContain("has no Claude login");
    expect(w.kinds()).toEqual(["begin", "fail"]);
  });

  test("a host whose swarm cannot be brought to this laptop's version is refused before the session is stopped", async () => {
    const w = world({
      statuses: ["idle"],
      hostCastGap:
        "the host runs cast 1.1.200, behind this laptop's 1.1.213, and installing 1.1.213 failed: ssh: timeout",
    });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(out.detail).toContain("behind this laptop's 1.1.213");
    expect(out.detail).toContain("left running here");
    expect(w.kinds()).toEqual(["begin", "fail"]);
  });

  test("a host out of memory is refused before the session is stopped", async () => {
    const w = world({
      statuses: ["idle"],
      hostRoom: { refuse: "swap 1.6 of 2.0 GB used" },
    });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(out.detail).toContain(
      "has no room for another session (swap 1.6 of 2.0 GB used)",
    );
    expect(out.detail).toContain("left running here");
    expect(w.kinds()).toEqual(["begin", "fail"]);
  });

  test("a host smaller than the repo needs takes the session, and the notice says what will not run there", async () => {
    const w = world({
      statuses: ["idle"],
      hostRoom: {
        small: "it has 3.7 GB of memory and this repo needs 12.0 GB",
      },
    });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("done");
    const finish = w.calls.find((c) => c[0] === "finish")?.[2] as {
      verification: string;
    };
    expect(finish.verification).toStartWith(
      "heads match. This host is too small",
    );
    expect(finish.verification).toContain("3.7 GB of memory");
    expect(finish.verification).toContain("swarm check");
  });
});
