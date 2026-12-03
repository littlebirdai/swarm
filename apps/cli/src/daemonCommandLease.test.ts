import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import {
  discardPrimedClaim,
  dropClaim,
  heldClaimCount,
  heldClaimToken,
  holdClaim,
  primeCommandClaims,
  releaseHeldClaims,
  releaseStrandedCommandClaims,
  takePrimedClaim,
} from "./command-claims.js";

// The command lease over the wire. The decision itself lives on the server and
// is tested there; what these cover is the daemon half: one round trip for a
// whole batch instead of one per command, a lease it primed but will not run
// handed straight back, and the leases a dead daemon left behind released by
// the next one.

const SITE = "https://example.invalid";
const TOKEN = "tok";

type Call = {
  command_id: string;
  boot_id: string;
  release?: boolean;
  token?: number;
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Records every claim request and answers each with `answer(call)`. */
function stubFetch(answer: (call: Call) => unknown): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    return { ok: true, json: async () => answer(body) } as any;
  }) as any;
  return calls;
}

describe("batch claims", () => {
  test("a batch costs one round trip per command and the executor spends the answer", async () => {
    const calls = stubFetch(() => ({ claimed: true }));
    primeCommandClaims(["a", "b", "c"], SITE, TOKEN);
    // All three requests are already out before the first command runs.
    expect(calls.map((c) => c.command_id).sort()).toEqual(["a", "b", "c"]);

    expect(await takePrimedClaim("a", SITE, TOKEN)).toEqual({
      claimed: true,
      sentAt: expect.any(Number),
    });
    expect(calls.length).toBe(3); // the primed answer, not a second ask
    await takePrimedClaim("b", SITE, TOKEN);
    await takePrimedClaim("c", SITE, TOKEN);
    expect(calls.length).toBe(3);
  });

  test("priming the same command twice asks once", () => {
    const calls = stubFetch(() => ({ claimed: true }));
    primeCommandClaims(["dup"], SITE, TOKEN);
    primeCommandClaims(["dup"], SITE, TOKEN);
    expect(calls.length).toBe(1);
  });

  test("a command nobody primed still claims on its own", async () => {
    const calls = stubFetch(() => ({ claimed: true }));
    expect(await takePrimedClaim("solo", SITE, TOKEN)).toEqual({
      claimed: true,
      sentAt: expect.any(Number),
    });
    expect(calls.length).toBe(1);
  });

  test("a lease this daemon will not run is handed back", async () => {
    const calls = stubFetch(() => ({ claimed: true }));
    primeCommandClaims(["deferred"], SITE, TOKEN);
    discardPrimedClaim("deferred", SITE, TOKEN);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.length).toBe(2);
    expect(calls[1]).toMatchObject({ command_id: "deferred", release: true });
  });

  test("a refused claim is not released", async () => {
    const calls = stubFetch(() => ({
      claimed: false,
      reason: "held_by_other",
    }));
    primeCommandClaims(["taken"], SITE, TOKEN);
    discardPrimedClaim("taken", SITE, TOKEN);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.length).toBe(1);
  });

  test("discarding a command that was never primed does nothing", async () => {
    const calls = stubFetch(() => ({ claimed: true }));
    discardPrimedClaim("unknown", SITE, TOKEN);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.length).toBe(0);
  });
});

describe("leases stranded by the previous daemon", () => {
  const config = {
    auth_token: TOKEN,
    convex_url: "https://example.convex.cloud",
  } as any;
  const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "claims-"));
  const write = (dir: string, bootId: string, ids: unknown) =>
    fs.writeFileSync(
      path.join(dir, `daemon.claims.${bootId}.json`),
      JSON.stringify({ boot_id: bootId, ids }),
    );

  test("the next daemon releases them under the boot id that took them", async () => {
    const calls = stubFetch(() => ({ released: true }));
    const dir = tmpDir();
    write(dir, "deadbeef", ["x", "y"]);

    expect(await releaseStrandedCommandClaims(config, dir, "0ff1ce")).toBe(2);
    expect(calls.map((c) => c.command_id).sort()).toEqual(["x", "y"]);
    // Only the holder may let go, so the request cannot carry our own id.
    for (const call of calls) {
      expect(call.boot_id).toBe("deadbeef");
      expect(call.release).toBe(true);
    }
    // Read once. A second boot must not re-release commands the fleet has moved on from.
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test("a primed claim remembers when it was asked, not when it was read", async () => {
    stubFetch(() => ({ claimed: true, remaining_ms: 60_000 }));
    const asked = Date.now();
    primeCommandClaims(["slow"], SITE, TOKEN);
    const realNow = Date.now;
    const later = spyOn(Date, "now").mockImplementation(
      () => realNow() + 30_000,
    );
    try {
      const claim = await takePrimedClaim("slow", SITE, TOKEN);
      expect(claim?.sentAt).toBeLessThan(asked + 5_000);
    } finally {
      later.mockRestore();
    }
  });

  test("our own file is left alone", async () => {
    const calls = stubFetch(() => ({ released: true }));
    const dir = tmpDir();
    write(dir, "0ff1ce", ["x"]);
    expect(await releaseStrandedCommandClaims(config, dir, "0ff1ce")).toBe(0);
    expect(calls.length).toBe(0);
    expect(fs.readdirSync(dir).length).toBe(1);
  });

  test("two dead daemons each get their own ids back under their own id", async () => {
    // One file per boot id, because a shared file lets two daemons on one
    // machine overwrite and then delete each other's record.
    const calls = stubFetch(() => ({ released: true }));
    const dir = tmpDir();
    write(dir, "aaaa", ["x"]);
    write(dir, "bbbb", ["y"]);
    expect(await releaseStrandedCommandClaims(config, dir, "0ff1ce")).toBe(2);
    expect(calls.find((c) => c.command_id === "x")!.boot_id).toBe("aaaa");
    expect(calls.find((c) => c.command_id === "y")!.boot_id).toBe("bbbb");
  });

  test("no file, an empty list, unreadable json and unrelated files are quiet no-ops", async () => {
    const calls = stubFetch(() => ({ released: true }));
    expect(await releaseStrandedCommandClaims(config, tmpDir(), "0ff1ce")).toBe(
      0,
    );

    const empty = tmpDir();
    write(empty, "deadbeef", []);
    expect(await releaseStrandedCommandClaims(config, empty, "0ff1ce")).toBe(0);

    const junk = tmpDir();
    fs.writeFileSync(
      path.join(junk, "daemon.claims.deadbeef.json"),
      "not json",
    );
    fs.writeFileSync(path.join(junk, "daemon.log"), "unrelated");
    expect(await releaseStrandedCommandClaims(config, junk, "0ff1ce")).toBe(0);
    expect(fs.readdirSync(junk)).toEqual(["daemon.log"]);

    expect(
      await releaseStrandedCommandClaims(
        config,
        "/nope/does/not/exist",
        "0ff1ce",
      ),
    ).toBe(0);
    expect(calls.length).toBe(0);
  });
});

describe("fencing tokens", () => {
  const savedDir = process.env.CODECAST_DIR;
  beforeEach(() => {
    process.env.CODECAST_DIR = fs.mkdtempSync(
      path.join(os.tmpdir(), "held-claims-"),
    );
  });
  afterEach(() => {
    for (const id of ["done", "open", "legacy", "stuck"]) dropClaim(id);
    if (savedDir === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = savedDir;
  });
  const config = {
    auth_token: TOKEN,
    convex_url: "https://example.convex.cloud",
  } as any;

  test("a claim asks without a token and a discarded claim hands its token back", async () => {
    const calls = stubFetch((call) =>
      call.release ? { released: true } : { claimed: true, token: 41 },
    );
    primeCommandClaims(["fenced"], SITE, TOKEN);
    discardPrimedClaim("fenced", SITE, TOKEN);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls[0].token).toBeUndefined();
    expect(calls[1]).toMatchObject({
      command_id: "fenced",
      release: true,
      token: 41,
    });
  });

  test("a held lease keeps its token until it is dropped or released", async () => {
    const calls = stubFetch(() => ({ released: true }));
    holdClaim("done", 3);
    holdClaim("open", 9);
    holdClaim("legacy");
    expect(heldClaimToken("open")).toBe(9);
    const [file] = fs.readdirSync(process.env.CODECAST_DIR!);
    expect(
      JSON.parse(
        fs.readFileSync(path.join(process.env.CODECAST_DIR!, file), "utf-8"),
      ).tokens,
    ).toEqual({ done: 3, open: 9 });
    dropClaim("done");
    expect(heldClaimToken("done")).toBeUndefined();

    expect(await releaseHeldClaims(config, 1_000)).toBe(2);
    expect(heldClaimCount()).toBe(0);
    const byId = Object.fromEntries(calls.map((c) => [c.command_id, c]));
    expect(Object.keys(byId).sort()).toEqual(["legacy", "open"]);
    expect(byId.open).toMatchObject({ release: true, token: 9 });
    expect("token" in byId.legacy).toBe(false);
  });

  test("a lease the server did not release stays held with its token", async () => {
    stubFetch(() => ({ released: false, reason: "not_holder" }));
    holdClaim("stuck", 5);
    expect(await releaseHeldClaims(config, 1_000)).toBe(0);
    expect(heldClaimToken("stuck")).toBe(5);
    dropClaim("stuck");
    expect(heldClaimCount()).toBe(0);
  });

  test("the next daemon releases a stranded lease with the token it was granted", async () => {
    const calls = stubFetch(() => ({ released: true }));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claims-"));
    fs.writeFileSync(
      path.join(dir, "daemon.claims.deadbeef.json"),
      JSON.stringify({
        boot_id: "deadbeef",
        ids: ["x", "y"],
        tokens: { x: 12 },
      }),
    );
    expect(await releaseStrandedCommandClaims(config, dir, "0ff1ce")).toBe(2);
    const byId = Object.fromEntries(calls.map((c) => [c.command_id, c]));
    expect(byId.x).toMatchObject({ boot_id: "deadbeef", token: 12 });
    expect("token" in byId.y).toBe(false);
  });
});
