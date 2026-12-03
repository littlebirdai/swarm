import { describe, expect, test } from "bun:test";
import {
  BANNER_COOLDOWN_KEYS,
  BANNER_COOLDOWN_MS,
  BANNER_GRACE_MS,
  BannerGate,
  bannerEntity,
  bannerRank,
  notificationRoute,
  showsBannerEntity,
  type BannerRequest,
} from "@codecast/desktop-contract/banner-gate";

type View = { active: string | null };

function fakeClock() {
  let t = 0;
  const timers = new Map<number, { fn: () => void; at: number }>();
  let next = 1;
  return {
    now: () => t,
    setTimer: (fn: () => void, ms: number) => {
      const id = next++;
      timers.set(id, { fn, at: t + ms });
      return id;
    },
    clearTimer: (id: unknown) => {
      timers.delete(id as number);
    },
    async advance(ms: number) {
      t += ms;
      for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (timer.at <= t) {
          timers.delete(id);
          timer.fn();
        }
      }
      await Promise.resolve();
    },
  };
}

function rig(claim?: (payload: BannerRequest) => boolean) {
  const clock = fakeClock();
  const delivered: BannerRequest[] = [];
  const gate = new BannerGate<View>({
    deliver: (payload) => delivered.push(payload),
    shows: (view, route) => showsBannerEntity(view.active, route),
    claim,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  return { clock, delivered, gate };
}

const away: View = { active: "/inbox" };

describe("banner routes and entities", () => {
  test("an explicit route wins over the conversation", () => {
    expect(notificationRoute({ route: "/chat/c1", conversationId: "x" })).toBe(
      "/chat/c1",
    );
    expect(notificationRoute({ conversationId: "x" })).toBe("/conversation/x");
    expect(notificationRoute({})).toBeNull();
    expect(notificationRoute(null)).toBeNull();
  });

  test("an entity is a path of two segments or more, without query or slash", () => {
    expect(bannerEntity("/conversation/c1?m=2#x")).toBe("/conversation/c1");
    expect(bannerEntity("/conversation/c1/")).toBe("/conversation/c1");
    expect(bannerEntity("/inbox")).toBeNull();
    expect(bannerEntity(null)).toBeNull();
    expect(showsBannerEntity("/conversation/c1", "/conversation/c1?x")).toBe(
      true,
    );
    expect(showsBannerEntity("/tasks", "/tasks")).toBe(false);
  });

  test("a completion outranks every other kind", () => {
    expect(bannerRank("done")).toBe(1);
    expect(bannerRank("needs_you")).toBe(0);
    expect(bannerRank(undefined)).toBe(0);
  });
});

describe("banner gate", () => {
  test("a view that shows the banner's entity silences it unless forced", async () => {
    const { gate, delivered } = rig();
    const reading: View = { active: "/conversation/c1" };
    expect(gate.admit(reading, { conversationId: "c1", kind: "done" })).toEqual(
      { shown: false, reason: "focused-active" },
    );
    expect(
      await gate.admit(reading, { conversationId: "c1", force: true }),
    ).toEqual({ shown: true });
    expect(delivered).toEqual([{ conversationId: "c1", force: true }]);
  });

  test("the claim hook drops a duplicate before any other rule", () => {
    const seen = new Set<string>();
    const { gate, delivered } = rig((payload) => {
      const key = payload.route ?? "";
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    expect(gate.admit(away, { route: "/tasks/t1" })).toEqual({ shown: true });
    expect(gate.admit(away, { route: "/tasks/t1" })).toEqual({
      shown: false,
      reason: "duplicate",
    });
    expect(delivered).toHaveLength(1);
  });

  test("a request waits out the grace and a completion supersedes it", async () => {
    const { gate, clock, delivered } = rig();
    const held = gate.admit(away, { conversationId: "c1", kind: "needs_you" });
    expect(held).toBeInstanceOf(Promise);
    expect(
      gate.admit(away, { conversationId: "c1", kind: "needs_you" }),
    ).toEqual({ shown: false, reason: "burst" });
    expect(gate.admit(away, { conversationId: "c1", kind: "done" })).toEqual({
      shown: true,
    });
    expect(await held).toEqual({ shown: false, reason: "superseded" });
    await clock.advance(BANNER_GRACE_MS);
    expect(delivered).toEqual([{ conversationId: "c1", kind: "done" }]);
  });

  test("one conversation banners once per cooldown", async () => {
    const { gate, clock } = rig();
    expect(gate.admit(away, { conversationId: "c1", kind: "done" })).toEqual({
      shown: true,
    });
    expect(
      gate.admit(away, { conversationId: "c1", kind: "needs_you" }),
    ).toEqual({ shown: false, reason: "cooldown" });
    await clock.advance(BANNER_COOLDOWN_MS + 1);
    const later = gate.admit(away, { conversationId: "c1", kind: "needs_you" });
    await clock.advance(BANNER_GRACE_MS);
    expect(await later).toEqual({ shown: true });
  });

  test("the cooldown remembers a bounded number of conversations", () => {
    const { gate } = rig();
    for (let i = 0; i < BANNER_COOLDOWN_KEYS + 10; i++)
      gate.admit(away, { conversationId: `c${i}`, kind: "done" });
    expect(gate.cooldown.size).toBe(BANNER_COOLDOWN_KEYS);
    expect(gate.cooldown.has("conversation:c0")).toBe(false);
    expect(gate.cooldown.has(`conversation:c${BANNER_COOLDOWN_KEYS + 9}`)).toBe(
      true,
    );
  });
});
