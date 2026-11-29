import { describe, expect, test } from "bun:test";
import {
  whileReporting,
  SharedTreeLedger,
  WAIT_FOR_STATUSES,
  migrateRow,
  runBatch,
} from "./runner.js";
import { facts, row, world } from "./runner.testkit.js";

describe("migrateRow — a session to the cloud", () => {
  test("idle session: fence, stop, wake host, push, flip, notice, confirm", async () => {
    const w = world({ statuses: ["idle"] });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("done");
    expect(w.kinds()).toEqual([
      "begin",
      "quiesce",
      "report",
      "prepareHost",
      "deviceOnline",
      "report",
      "transferToCloud",
      "report",
      "finish",
      "notice",
      "confirm",
    ]);
    expect(w.calls.find((c) => c[0] === "quiesce")).toEqual([
      "quiesce",
      "m1",
      "idle",
    ]);
    expect(w.calls.find((c) => c[0] === "transferToCloud")).toEqual([
      "transferToCloud",
      "s1",
      false,
      undefined,
    ]);
    expect(w.calls.find((c) => c[0] === "finish")).toEqual([
      "finish",
      "m1",
      {
        project_path: "/home/ubuntu/work/a",
        git_root: "/home/ubuntu/work/a",
        verification: "heads match",
        source_path: "/Users/me/src/repo/.codecast/worktrees/a",
      },
    ]);
    expect(w.calls.find((c) => c[0] === "confirm")).toEqual([
      "confirm",
      "m1",
      true,
      "running on Linux box",
    ]);
    expect(w.calls.some((c) => c[0] === "fail")).toBe(false);
  });

  test("what the source's quiesce names outside the agent's tree reaches the destination's notice", async () => {
    const outside = [
      { pid: 7, name: "ffmpeg", via: "background" },
      { pid: 8, name: "bun", via: "tmux" },
    ];
    const w = world({
      statuses: ["idle"],
      quiesceResults: [{ quiesced: true, had_pane: true, outside }],
    });
    expect(
      (await migrateRow(w.io, w.batch, row(), new SharedTreeLedger())).outcome,
    ).toBe("done");
    expect(w.calls.find((c) => c[0] === "noticeFacts")).toEqual([
      "noticeFacts",
      outside,
    ]);
  });

  test("siblings from one folder: the first pushes, the second skips the tree and verifies against the first one's snapshot", async () => {
    const w = world({
      begin: {
        m1: facts(),
        m2: facts({ session_id: "s2", conversation_id: "c2" }),
      },
    });
    const ledger = new SharedTreeLedger();
    const [a, b] = await Promise.all([
      migrateRow(w.io, w.batch, row(), ledger),
      migrateRow(
        w.io,
        w.batch,
        row({ migration_id: "m2", conversation_id: "c2", session_id: "s2" }),
        ledger,
      ),
    ]);
    expect([a.outcome, b.outcome]).toEqual(["done", "done"]);
    expect(w.calls.filter((c) => c[0] === "transferToCloud")).toEqual([
      ["transferToCloud", "s1", false, undefined],
      ["transferToCloud", "s2", true, "snap-s1"],
    ]);
  });

  test("a sibling whose push failed hands the push to the next one instead of letting it skip the tree", async () => {
    const ledger = new SharedTreeLedger();
    expect(ledger.claim("k")).toBe(true);
    const waiting = ledger.awaitPushed("k");
    ledger.release("k");
    expect(await waiting).toEqual({ pushed: false });
    expect(ledger.claim("k")).toBe(true);
    ledger.settle("k", "snap");
    expect(await ledger.awaitPushed("k")).toEqual({
      pushed: true,
      head: "snap",
    });
  });

  test("a running session stopped for a move that then fails is restarted where it is; one that was not running is left alone", async () => {
    const stopped = world({
      quiesceResults: [{ quiesced: true, had_pane: true }],
      transferError: "push refused",
    });
    expect(
      (
        await migrateRow(
          stopped.io,
          stopped.batch,
          row(),
          new SharedTreeLedger(),
        )
      ).outcome,
    ).toBe("failed");
    expect(stopped.calls.filter((c) => c[0] === "restore")).toEqual([
      ["restore", "m1"],
    ]);
    const parked = world({
      quiesceResults: [{ quiesced: true, had_pane: false }],
      transferError: "push refused",
    });
    await migrateRow(parked.io, parked.batch, row(), new SharedTreeLedger());
    expect(parked.calls.some((c) => c[0] === "restore")).toBe(false);
  });

  test("mid-turn session: waits, polling, until the turn ends — then stops it gently", async () => {
    const w = world({ statuses: ["working", "working", "thinking", "idle"] });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("done");
    const waits = w.calls.filter(
      (c) =>
        c[0] === "report" &&
        c[2] === "waiting_idle" &&
        c[3] !== "rehearsing the move",
    );
    expect(waits).toHaveLength(3);
    expect(String(waits[0][3])).toContain(
      "waiting for the current turn to finish (working",
    );
    expect(w.calls.filter((c) => c[0] === "facts")).toHaveLength(3);
    expect(w.calls.find((c) => c[0] === "quiesce")).toEqual([
      "quiesce",
      "m1",
      "idle",
    ]);
    // The fence went up BEFORE the wait: begin precedes every facts poll.
    expect(w.kinds().indexOf("begin")).toBeLessThan(w.kinds().indexOf("facts"));
  });

  test("past the idle window the turn is interrupted, and the confirmation says so", async () => {
    const w = world({
      batch: { wait_for_idle_ms: 12_000 },
      statuses: Array(10).fill("working"),
    });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("done");
    expect(w.calls.find((c) => c[0] === "quiesce")).toEqual([
      "quiesce",
      "m1",
      "force",
    ]);
    expect(w.calls.find((c) => c[0] === "confirm")?.[3]).toContain(
      "interrupted",
    );
    // Bounded: only as many polls as the window allows (5s cadence into 12s).
    expect(w.calls.filter((c) => c[0] === "facts").length).toBeLessThanOrEqual(
      3,
    );
  });

  test("a resource offload timeout leaves the live turn and its files untouched", async () => {
    const w = world({
      batch: { wait_for_idle_ms: 12_000, interrupt_on_timeout: false },
      statuses: Array(10).fill("working"),
    });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(w.kinds()).not.toContain("quiesce");
    expect(w.kinds()).not.toContain("transferToCloud");
    expect(w.calls.find((c) => c[0] === "fail")?.join(" ")).toContain(
      "left running",
    );
  });

  test("a turn racing the safe offload stop is never force-stopped", async () => {
    const w = world({
      batch: { wait_for_idle_ms: 0, interrupt_on_timeout: false },
      statuses: ["idle"],
      quiesceResults: [{ quiesced: false, reason: "working" }],
    });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(w.calls.filter((c) => c[0] === "quiesce")).toEqual([
      ["quiesce", "m1", "idle"],
    ]);
    expect(w.kinds()).not.toContain("transferToCloud");
  });

  test("wait window of zero interrupts at once", async () => {
    const w = world({ batch: { wait_for_idle_ms: 0 }, statuses: ["working"] });
    await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(w.calls.filter((c) => c[0] === "facts")).toHaveLength(0);
    expect(w.calls.find((c) => c[0] === "quiesce")).toEqual([
      "quiesce",
      "m1",
      "force",
    ]);
  });

  test("a permission prompt is not waited on — the answer could never arrive through the fence", async () => {
    const w = world({ statuses: ["permission_blocked"] });
    await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(w.calls.filter((c) => c[0] === "facts")).toHaveLength(0);
    expect(w.calls.find((c) => c[0] === "quiesce")).toEqual([
      "quiesce",
      "m1",
      "idle",
    ]);
    expect(WAIT_FOR_STATUSES.has("permission_blocked")).toBe(false);
    expect(WAIT_FOR_STATUSES.has("working")).toBe(true);
  });

  test("a turn that starts between the check and the stop is waited out, then stopped", async () => {
    const w = world({
      statuses: ["idle"],
      quiesceResults: [
        { quiesced: false, reason: "status-working" },
        { quiesced: true },
      ],
    });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("done");
    expect(w.calls.filter((c) => c[0] === "quiesce").map((c) => c[2])).toEqual([
      "idle",
      "idle",
    ]);
    expect(
      w.calls.some(
        (c) => c[0] === "report" && String(c[3]).includes("a turn started"),
      ),
    ).toBe(true);
  });

  test("the stop command dying in the queue fails the row before anything is transferred", async () => {
    const w = world({ statuses: ["idle"] });
    // Never executes: commandStatus keeps answering "not yet".
    w.io.enqueueQuiesce = async () => ({
      command_id: "dead",
      target_device_id: "laptop",
    });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(out.detail).toContain("did not pick up the stop command");
    expect(w.calls.some((c) => c[0] === "transferToCloud")).toBe(false);
    expect(w.calls.find((c) => c[0] === "fail")?.[3]).toBe(false);
  });

  test("a transfer error fails the row (fence lifted by fail) and never flips ownership", async () => {
    const w = world({
      statuses: ["idle"],
      transferError: "rsync: connection unexpectedly closed",
    });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out).toEqual({
      migration_id: "m1",
      outcome: "failed",
      detail: "rsync: connection unexpectedly closed",
    });
    expect(w.calls.some((c) => c[0] === "finish")).toBe(false);
    expect(w.calls.find((c) => c[0] === "fail")).toEqual([
      "fail",
      "m1",
      "rsync: connection unexpectedly closed",
      false,
    ]);
  });

  // jx758nr: moved to a host whose login had lapsed, it lost its background
  test("a resume that errors on the destination is reported as a failure of the moved session", async () => {
    const w = world({ statuses: ["idle"], resumeError: "No local checkout" });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(w.calls.find((c) => c[0] === "confirm")).toEqual([
      "confirm",
      "m1",
      false,
      "moved, but the resume on Linux box failed: No local checkout",
    ]);
  });

  test("a resume nobody confirms still counts as moved, with an honest stage", async () => {
    const w = world({ statuses: ["idle"], resumeNeverExecutes: true });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("done");
    expect(w.calls.find((c) => c[0] === "confirm")?.[3]).toContain(
      "has not confirmed the resume yet",
    );
  });

  test("safe offload never marks an unconfirmed destination resume successful", async () => {
    const w = world({ statuses: ["idle"], resumeNeverExecutes: true });
    w.batch.interrupt_on_timeout = false;
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(w.calls.find((c) => c[0] === "confirm")?.[2]).toBe(false);
    expect(out.detail).toContain("not confirmed the resume");
  });

  test("a refused begin is a skip, not a failure", async () => {
    const w = world({
      begin: { m1: { ok: false, reason: "row is cancelled" } },
    });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out).toEqual({
      migration_id: "m1",
      outcome: "skipped",
      detail: "row is cancelled",
    });
    expect(w.kinds()).toEqual(["begin"]);
  });

  test("cancelling the batch during the idle wait releases the row as cancelled", async () => {
    const w = world({
      statuses: ["working", "working", "working"],
      cancelAfterPolls: 2,
    });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("cancelled");
    expect(w.calls.find((c) => c[0] === "fail")).toEqual([
      "fail",
      "m1",
      "cancelled before the transfer started",
      true,
    ]);
    expect(w.calls.some((c) => c[0] === "quiesce")).toBe(false);
  });

  test("a cloud host that never comes online fails the row after the stop", async () => {
    const w = world({ statuses: ["idle"], deviceOnline: false });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(out.detail).toBe("Linux box never came online");
    expect(w.calls.some((c) => c[0] === "transferToCloud")).toBe(false);
  });

  test("safe offload verifies the host is online before stopping the source", async () => {
    const w = world({ statuses: ["idle"], deviceOnline: false });
    w.batch.interrupt_on_timeout = false;
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(out.detail).toContain("left running locally");
    expect(
      w.calls.some((c) => c[0] === "quiesce" || c[0] === "transferToCloud"),
    ).toBe(false);
  });
});

describe("migrateRow — a session back to the laptop", () => {
  test("wakes the box, stops the session THERE, pulls, flips to this machine", async () => {
    const w = world({
      begin: {
        m1: facts({
          direction: "to_local",
          owner_device_id: "box",
          owner_is_remote: true,
          owner_label: "Linux box",
          to_device_id: "laptop",
          to_label: "MacBook",
          project_path: "/home/ubuntu/work/repo/.codecast/worktrees/a",
          agent_status: "idle",
        }),
      },
    });
    const out = await migrateRow(
      w.io,
      w.batch,
      row({
        direction: "to_local",
        from_device_id: "box",
        to_device_id: "laptop",
      }),
      new SharedTreeLedger(),
    );
    expect(out.outcome).toBe("done");
    expect(w.kinds()).toEqual([
      "begin",
      "report",
      "prepareHost",
      "deviceOnline",
      "quiesce",
      "report",
      "transferToLocal",
      "report",
      "finish",
      "notice",
      "confirm",
    ]);
    expect(w.calls.find((c) => c[0] === "prepareHost")).toEqual([
      "prepareHost",
      "box",
    ]);
    expect(w.calls.find((c) => c[0] === "finish")?.[2]).toMatchObject({
      project_path: "/Users/me/src/repo/.codecast/worktrees/a",
      source_path: "/home/ubuntu/work/repo/.codecast/worktrees/a",
    });
  });
});

describe("shared worktrees", () => {
  test("two sessions in one worktree push the tree once; the second waits and pushes only its transcript", async () => {
    const w = world({
      batch: { concurrency: 2 },
      rows: [
        row(),
        row({
          migration_id: "m2",
          conversation_id: "c2",
          session_id: "s2",
          short_id: "bbbbbbb",
          position: 1,
        }),
      ],
      begin: {
        m1: facts({ agent_status: "idle" }),
        m2: facts({
          conversation_id: "c2",
          session_id: "s2",
          agent_status: "idle",
        }),
      },
    });
    const outcomes = await runBatch(w.io);
    expect(outcomes.map((o) => o.outcome)).toEqual(["done", "done"]);
    const pushes = w.calls.filter((c) => c[0] === "transferToCloud");
    expect(pushes).toHaveLength(2);
    const trees = pushes.filter((c) => c[2] === false);
    const transcripts = pushes.filter((c) => c[2] === true);
    expect(trees).toHaveLength(1);
    expect(transcripts).toHaveLength(1);
    // The tree push finished before the transcript-only push began.
    expect(w.calls.indexOf(trees[0])).toBeLessThan(
      w.calls.indexOf(transcripts[0]),
    );
  });

  test("a failed tree push releases the followers to push the tree themselves", async () => {
    const ledger = new SharedTreeLedger();
    expect(ledger.claim("k")).toBe(true);
    expect(ledger.claim("k")).toBe(false);
    let followerRan = false;
    const follower = ledger.awaitPushed("k").then(() => {
      followerRan = true;
    });
    ledger.release("k");
    await follower;
    expect(followerRan).toBe(true);
    // After the release the key is free again: the follower becomes the owner.
    expect(ledger.claim("k")).toBe(true);
  });
});

describe("runBatch", () => {
  test("takes only this batch's queued rows, in position order, and tallies", async () => {
    const w = world({
      rows: [
        row({ migration_id: "m3", position: 2 }),
        row({ migration_id: "m1", position: 0 }),
        row({ migration_id: "m2", position: 1, status: "done" }),
      ],
      begin: {
        m1: facts({ agent_status: "idle" }),
        m3: facts({ agent_status: "idle" }),
      },
    });
    const outcomes = await runBatch(w.io);
    expect(outcomes.map((o) => o.migration_id)).toEqual(["m1", "m3"]);
    expect(w.calls.filter((c) => c[0] === "begin").map((c) => c[1])).toEqual([
      "m1",
      "m3",
    ]);
    expect(String(w.calls.at(-1)?.[1])).toContain("2 done");
  });

  test("a row whose failure report itself throws fails alone; the runner moves the rest", async () => {
    const w = world({
      batch: { concurrency: 1 },
      rows: [
        row(),
        row({
          migration_id: "m2",
          conversation_id: "c2",
          session_id: "s2",
          short_id: "bbbbbbb",
          position: 1,
        }),
      ],
      begin: {
        m1: facts({ agent_status: "idle" }),
        m2: facts({
          conversation_id: "c2",
          session_id: "s2",
          agent_status: "idle",
        }),
      },
    });
    const transfer = w.io.transferToCloud;
    w.io.transferToCloud = async (f, o) => {
      if (f.session_id !== "s2") throw new Error("lost connection");
      return transfer(f, o);
    };
    let failCalls = 0;
    w.io.fail = async () => {
      failCalls++;
      throw new Error(
        "ECONNRESET: The socket connection was closed unexpectedly",
      );
    };
    const outcomes = await runBatch(w.io);
    expect(outcomes.map((o) => [o.migration_id, o.outcome])).toEqual([
      ["m1", "failed"],
      ["m2", "done"],
    ]);
    expect(failCalls).toBe(2);
  });

  test("no batch → throws", async () => {
    const w = world({});
    w.io.loadBatch = async () => null;
    await expect(runBatch(w.io)).rejects.toThrow("no such batch");
  });
});

test("safe offload cannot report success when no destination resume was queued", async () => {
  const w = world({ statuses: ["idle"] });
  w.batch.interrupt_on_timeout = false;
  w.io.finish = async () => ({ ok: true, resume_command_id: null });
  const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
  expect(out.outcome).toBe("failed");
  expect(out.detail).toContain("no destination resume was queued");
  expect(w.calls.find((c) => c[0] === "confirm")?.[2]).toBe(false);
});

describe("whileReporting", () => {
  test("a long transfer re-reports its stage with the time so far, and stops once it ends", async () => {
    const reports: string[] = [];
    let now = 0;
    const io = {
      now: () => now,
      report: async (_id: string, p: { stage?: string }) => {
        reports.push(p.stage ?? "");
      },
    };
    const out = await whileReporting(
      io as any,
      "m1",
      "pulling",
      async () => {
        now = 3 * 60_000;
        await new Promise((r) => setTimeout(r, 30));
        return "ok";
      },
      5,
    );
    expect(out).toBe("ok");
    expect(reports[0]).toBe("pulling");
    expect(reports.slice(1).length).toBeGreaterThan(0);
    expect(reports[1]).toBe("pulling (3m so far)");
    const settled = reports.length;
    await new Promise((r) => setTimeout(r, 20));
    expect(reports.length).toBe(settled);
  });
});
