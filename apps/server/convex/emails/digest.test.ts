import { describe, expect, test } from "bun:test";
import {
  ACTIVE_MS,
  COOLDOWN_MS,
  countableChatMessage,
  digestEligible,
  digestSubject,
  entityUrl,
  isEmailWorthyNotification,
  notificationEntry,
  sweep,
} from "./digest";
import { notificationDigest } from "./templates";
import { makeFakeDb } from "../testDb";

const NOW = 1_800_000_000_000;

describe("isEmailWorthyNotification", () => {
  test("session-state and decision-card noise is structurally excluded", () => {
    expect(isEmailWorthyNotification({ type: "done" })).toBe(false);
    expect(isEmailWorthyNotification({ type: "failed" })).toBe(false);
    expect(isEmailWorthyNotification({ type: "needs_you" })).toBe(false);
    expect(
      isEmailWorthyNotification({
        type: "needs_you",
        entity_type: "conversation",
      }),
    ).toBe(false);
    expect(
      isEmailWorthyNotification({
        type: "needs_you",
        decision_waiting: true,
        link: "/decisions/sd-1",
      }),
    ).toBe(false);
    expect(
      isEmailWorthyNotification({
        type: "needs_you",
        entity_type: "task",
        link: "/decisions/sd-1",
      }),
    ).toBe(false);
  });

  test("direct, personal needs_you rows are included", () => {
    expect(
      isEmailWorthyNotification({
        type: "needs_you",
        actor_user_id: "users_alice",
        entity_type: "conversation",
      }),
    ).toBe(true);
    expect(
      isEmailWorthyNotification({
        type: "needs_you",
        entity_type: "chat_channel",
      }),
    ).toBe(true);
    expect(
      isEmailWorthyNotification({
        type: "needs_you",
        entity_type: "task",
      }),
    ).toBe(true);
    expect(
      isEmailWorthyNotification({
        type: "needs_you",
        entity_type: "team",
      }),
    ).toBe(true);
  });
});

describe("digestEligible", () => {
  test("unsubscribed never sends", () => {
    expect(
      digestEligible({
        emailPref: false,
        lastSentAt: undefined,
        lastInputAt: undefined,
        now: NOW,
      }).send,
    ).toBe(false);
  });
  test("absent preference reads as on", () => {
    expect(
      digestEligible({
        emailPref: undefined,
        lastSentAt: undefined,
        lastInputAt: undefined,
        now: NOW,
      }).send,
    ).toBe(true);
  });
  test("recent keyboard input suppresses", () => {
    const r = digestEligible({
      emailPref: true,
      lastSentAt: undefined,
      lastInputAt: NOW - ACTIVE_MS + 1000,
      now: NOW,
    });
    expect(r).toEqual({ send: false, reason: "active" });
  });
  test("input older than ACTIVE_MS does not suppress", () => {
    expect(
      digestEligible({
        emailPref: true,
        lastSentAt: undefined,
        lastInputAt: NOW - ACTIVE_MS - 1000,
        now: NOW,
      }).send,
    ).toBe(true);
  });
  test("cooldown suppresses a second digest", () => {
    const r = digestEligible({
      emailPref: true,
      lastSentAt: NOW - COOLDOWN_MS + 60_000,
      lastInputAt: undefined,
      now: NOW,
    });
    expect(r).toEqual({ send: false, reason: "cooldown" });
  });
  test("cooldown elapsed allows", () => {
    expect(
      digestEligible({
        emailPref: true,
        lastSentAt: NOW - COOLDOWN_MS - 1,
        lastInputAt: undefined,
        now: NOW,
      }).send,
    ).toBe(true);
  });
});

describe("entityUrl", () => {
  const site = "https://swarm.littlebird.ai";
  test("explicit link wins", () => {
    expect(
      entityUrl(site, {
        link: "https://swarm.littlebird.ai/a/x?c=1",
        entity_type: "task",
        entity_id: "t1",
      }),
    ).toBe("https://swarm.littlebird.ai/a/x?c=1");
  });
  test("task/doc/plan routes", () => {
    expect(entityUrl(site, { entity_type: "task", entity_id: "t1" })).toBe(
      "https://swarm.littlebird.ai/tasks/t1",
    );
    expect(entityUrl(site, { entity_type: "doc", entity_id: "d1" })).toBe(
      "https://swarm.littlebird.ai/docs/d1",
    );
    expect(entityUrl(site, { entity_type: "plan", entity_id: "p1" })).toBe(
      "https://swarm.littlebird.ai/plans/p1",
    );
  });
  test("chat deep-links to the message", () => {
    expect(
      entityUrl(site, {
        entity_type: "chat_channel",
        entity_id: "c1",
        chat_message_id: "m9",
      }),
    ).toBe("https://swarm.littlebird.ai/chat/c1?m=m9");
    expect(
      entityUrl(site, { entity_type: "chat_channel", entity_id: "c1" }),
    ).toBe("https://swarm.littlebird.ai/chat/c1");
  });
  test("code, org, infra and settings entity routes mirror web routes", () => {
    expect(entityUrl(site, { entity_type: "team", entity_id: "t1" })).toBe(
      "https://swarm.littlebird.ai/settings/team",
    );
    expect(
      entityUrl(site, { entity_type: "code", entity_id: "org/repo#42" }),
    ).toBe("https://swarm.littlebird.ai/pr/org/repo/42");
    expect(
      entityUrl(site, { entity_type: "code", entity_id: "org/repo@deadbeef" }),
    ).toBe("https://swarm.littlebird.ai/commit/org/repo/deadbeef");
    expect(entityUrl(site, { entity_type: "device", entity_id: "d1" })).toBe(
      "https://swarm.littlebird.ai/settings/devices",
    );
    expect(entityUrl(site, { entity_type: "machine", entity_id: "m1" })).toBe(
      "https://swarm.littlebird.ai/resources?offload=m1",
    );
    expect(entityUrl(site, { entity_type: "passkey", entity_id: "p1" })).toBe(
      "https://swarm.littlebird.ai/settings/accounts",
    );
    expect(
      entityUrl(site, { entity_type: "metric_watch", entity_id: "mw-1" }),
    ).toBe("https://swarm.littlebird.ai/ops/metrics/mw-1");
    expect(entityUrl(site, { entity_type: "deploy", entity_id: "dp-1" })).toBe(
      "https://swarm.littlebird.ai/deploys?deploy=dp-1",
    );
    expect(
      entityUrl(site, { entity_type: "org_role", entity_id: "or-1" }),
    ).toBe("https://swarm.littlebird.ai/org/or-1");
  });
  test("conversation fallback, then notifications page", () => {
    expect(entityUrl(site, { conversation_id: "cv1" })).toBe(
      "https://swarm.littlebird.ai/conversation/cv1",
    );
    expect(entityUrl(site, {})).toBe(
      "https://swarm.littlebird.ai/notifications",
    );
  });
});

describe("notificationEntry", () => {
  test("names the actor and action, trims long messages", () => {
    const e = notificationEntry("https://swarm.littlebird.ai", {
      type: "needs_you",
      message: "x".repeat(300),
      actor: "Grace",
      entity_type: "chat_channel",
      entity_id: "c1",
    });
    expect(e.title).toBe("**Grace** messaged you in chat");
    expect(e.excerpt!.length).toBe(241);
    expect(e.excerpt!.endsWith("…")).toBe(true);
  });
  test("unknown actor falls back to Someone", () => {
    expect(
      notificationEntry("https://swarm.littlebird.ai", {
        type: "needs_you",
        message: "hi",
      }).title,
    ).toBe("**Someone** needs your attention");
  });
  test("derives reply, mention, and comment phrases even without comment_id", () => {
    expect(
      notificationEntry("https://swarm.littlebird.ai", {
        type: "needs_you",
        actor: "Sam",
        entity_type: "code",
        entity_id: "org/repo@abc",
        message: "Sam replied to your comment on foo.ts: yes",
      }).title,
    ).toBe("**Sam** replied to your comment");
    expect(
      notificationEntry("https://swarm.littlebird.ai", {
        type: "needs_you",
        actor: "Sam",
        entity_type: "task",
        entity_id: "t1",
        message: "mentioned you on ct-1: check this",
      }).title,
    ).toBe("**Sam** mentioned you on a task");
    expect(
      notificationEntry("https://swarm.littlebird.ai", {
        type: "needs_you",
        actor: "Sam",
        entity_type: "doc",
        entity_id: "d1",
        message: "commented on the doc: looks good",
      }).title,
    ).toBe("**Sam** commented on a doc");
    expect(
      notificationEntry("https://swarm.littlebird.ai", {
        type: "needs_you",
        actor: "Sam",
        entity_type: "doc",
        entity_id: "d1",
        message: 'Sam asks to edit "Launch plan"',
      }).title,
    ).toBe("**Sam** asks to edit a doc");
    expect(
      notificationEntry("https://swarm.littlebird.ai", {
        type: "needs_you",
        actor: "Sam",
        entity_type: "artifact",
        entity_id: "page-1",
        message: "Sam mentioned you on your page: check section 2",
      }).title,
    ).toBe("**Sam** mentioned you on your published page");
    expect(
      notificationEntry("https://swarm.littlebird.ai", {
        type: "needs_you",
        actor: "Sam",
        entity_type: "artifact",
        entity_id: "page-1",
        message: "Sam replied to your comment on your page: agreed",
      }).title,
    ).toBe("**Sam** replied to your comment on your published page");
    expect(
      notificationEntry("https://swarm.littlebird.ai", {
        type: "needs_you",
        actor: "Sam",
        entity_type: "artifact",
        entity_id: "page-1",
        message: "Sam commented on your page: nice",
      }).title,
    ).toBe("**Sam** commented on your published page");
  });
});

describe("digestSubject", () => {
  test("blocking decisions lead", () => {
    const s = digestSubject({
      blockingDecisions: 2,
      advisoryDecisions: 0,
      personalCount: 5,
      chatChannels: [],
      chatCount: 0,
    });
    expect(s.subject).toBe("2 agents are blocked on your decisions");
    expect(s.preheader).toContain("2 decisions");
  });
  test("single blocking decision is singular", () => {
    expect(
      digestSubject({
        blockingDecisions: 1,
        advisoryDecisions: 0,
        personalCount: 0,
        chatChannels: [],
        chatCount: 0,
      }).subject,
    ).toBe("An agent is blocked on your decision");
  });
  test("personal item leads with the actor line and a count of the rest", () => {
    const s = digestSubject({
      blockingDecisions: 0,
      advisoryDecisions: 0,
      firstPersonalTitle: "**Grace** mentioned you",
      personalCount: 3,
      chatChannels: ["general"],
      chatCount: 4,
    });
    expect(s.subject).toBe("Grace mentioned you — and 6 more");
    expect(s.subject).not.toContain("**");
  });
  test("chat-only subject names the channel", () => {
    expect(
      digestSubject({
        blockingDecisions: 0,
        advisoryDecisions: 0,
        personalCount: 0,
        chatChannels: ["design"],
        chatCount: 7,
      }).subject,
    ).toBe("7 unread messages in #design");
  });
});

describe("countableChatMessage", () => {
  test("mirrors chat.ts channel-unread rules", () => {
    expect(countableChatMessage({ user_id: "other" }, "me")).toBe(true);
    expect(countableChatMessage({ user_id: "me" }, "me")).toBe(false);
    expect(
      countableChatMessage({ user_id: "other", deleted_at: 1 }, "me"),
    ).toBe(false);
    expect(
      countableChatMessage({ user_id: "other", thread_root_id: "root" }, "me"),
    ).toBe(false);
  });
});

describe("notificationDigest template", () => {
  test("renders sections, entries, more-count, unsubscribe", () => {
    const e = notificationDigest({
      subject: "Grace mentioned you — and 2 more",
      preheader: "Waiting for you: 3 mentions & comments.",
      sections: [
        {
          heading: "Decisions waiting on you",
          entries: [
            {
              title: "**Ship the migration now or after backup?**",
              excerpt: "Backup runs at 02:00 UTC.",
              url: "https://swarm.littlebird.ai/conversation/x",
              linkLabel: "Answer",
            },
          ],
        },
        {
          heading: "Mentions & comments",
          entries: [
            {
              title: "**Grace** mentioned you",
              excerpt: "<b>can</b> you look?",
              url: "https://swarm.littlebird.ai/chat/c?m=m",
            },
          ],
        },
      ],
      moreCount: 4,
      settingsUrl: "https://swarm.littlebird.ai/settings/notifications",
      unsubscribeUrl:
        "https://convex.swarm.littlebird.ai/cli/email/unsubscribe?token=abc",
    });
    expect(e.html).toContain("DECISIONS WAITING ON YOU");
    expect(e.html).toContain("Ship the migration now or after backup?");
    expect(e.html).toContain("&lt;b&gt;can&lt;/b&gt;");
    expect(e.html).not.toContain("<b>can</b>");
    expect(e.html).toContain("and 4 more");
    expect(e.html).toContain(
      'href="https://convex.swarm.littlebird.ai/cli/email/unsubscribe?token=abc"',
    );
    expect(e.text).toContain("* Grace mentioned you");
    expect(e.text).toContain("https://swarm.littlebird.ai/chat/c?m=m");
    expect(e.text).toContain(
      "Unsubscribe (https://convex.swarm.littlebird.ai/cli/email/unsubscribe?token=abc)",
    );
  });
});

// ---------------------------------------------------------------------------
// Sweep: the loop and the suppression rules come from @platform/email, the
// reads and writes below them are codecast's. These cases pin that wiring —
// who gets skipped, what gets persisted, and what the delivery action is
// handed — so a change on either side of the seam shows up here.
// ---------------------------------------------------------------------------

const MIN = 60 * 1000;

function sweepCtx(over: Partial<Record<string, any[]>> = {}) {
  const tables: Record<string, any[]> = {
    users: [],
    notifications: [],
    session_decisions: [],
    decision_inbox: [],
    user_presence: [],
    team_memberships: [],
    chat_channels: [],
    chat_reads: [],
    chat_messages: [],
    ...over,
  };
  const db = makeFakeDb(tables);
  const scheduled: any[] = [];
  const ctx = {
    db,
    scheduler: {
      runAfter: async (_ms: number, _fn: unknown, args: any) => {
        scheduled.push(args);
      },
    },
  } as any;
  return { ctx, db, tables, scheduled };
}

const ADA = "users_ada";

const user = (over: any = {}) => ({
  _id: ADA,
  email: "ada@example.com",
  name: "Ada",
  ...over,
});

const mention = (createdAt: number, over: any = {}) => ({
  _id: `notifications_${Math.random().toString(36).slice(2)}`,
  recipient_user_id: ADA,
  actor_user_id: "users_grace",
  actor_name: "Grace",
  entity_type: "doc",
  entity_id: "docs_1",
  comment_id: "comments_1",
  type: "needs_you",
  message: "look at this",
  read: false,
  created_at: createdAt,
  ...over,
});

const runSweep = (ctx: any) => (sweep as any)._handler(ctx, {});

describe("digest sweep", () => {
  test("an unread mention schedules one digest, mints a token, and stamps the send", async () => {
    const now = Date.now();
    const c = sweepCtx({
      users: [user()],
      notifications: [mention(now - 20 * MIN)],
    });

    const res = await runSweep(c.ctx);

    expect(res).toEqual({ candidates: 1, sent: 1 });
    expect(c.scheduled.length).toBe(1);
    expect(c.scheduled[0].to).toBe("ada@example.com");
    expect(c.scheduled[0].sections[0].heading).toBe("Mentions & comments");
    expect(c.scheduled[0].sections[0].entries[0].title).toBe(
      "**Grace** commented on a doc",
    );

    const row = c.tables.users[0];
    expect(row.email_unsub_token).toMatch(/^[a-z0-9]{32}$/);
    expect(c.scheduled[0].unsub_token).toBe(row.email_unsub_token);
    expect(row.email_digest_last_sent_at).toBeGreaterThanOrEqual(now);
  });

  test("a Slack snapshot name beats the workspace bridge user", async () => {
    const now = Date.now();
    const c = sweepCtx({
      users: [
        user(),
        {
          _id: "users_bridge",
          name: "Union (Slack)",
          email: "slack@example.com",
        },
      ],
      notifications: [
        mention(now - 20 * MIN, {
          actor_user_id: "users_bridge",
          actor_name: "Aivery",
        }),
      ],
    });

    await runSweep(c.ctx);

    expect(c.scheduled[0].sections[0].entries[0].title).toBe(
      "**Aivery** commented on a doc",
    );
  });

  test("an existing unsubscribe token is reused, never re-minted", async () => {
    const now = Date.now();
    const token = "z".repeat(32);
    const c = sweepCtx({
      users: [user({ email_unsub_token: token })],
      notifications: [mention(now - 20 * MIN)],
    });

    await runSweep(c.ctx);

    expect(c.scheduled[0].unsub_token).toBe(token);
    expect(c.tables.users[0].email_unsub_token).toBe(token);
  });

  test("recent keyboard input suppresses the send", async () => {
    const now = Date.now();
    const c = sweepCtx({
      users: [user()],
      notifications: [mention(now - 20 * MIN)],
      user_presence: [
        { _id: "user_presence_1", user_id: ADA, last_input_at: now - MIN },
      ],
    });

    expect(await runSweep(c.ctx)).toEqual({ candidates: 1, sent: 0 });
    expect(c.scheduled.length).toBe(0);
    expect(c.tables.users[0].email_digest_last_sent_at).toBeUndefined();
  });

  test("cooldown suppresses a second digest", async () => {
    const now = Date.now();
    const c = sweepCtx({
      users: [user({ email_digest_last_sent_at: now - 5 * MIN })],
      notifications: [mention(now - 20 * MIN)],
    });

    expect(await runSweep(c.ctx)).toEqual({ candidates: 1, sent: 0 });
    expect(c.scheduled.length).toBe(0);
  });

  test("the master switch off suppresses the send", async () => {
    const now = Date.now();
    const c = sweepCtx({
      users: [
        user({ notification_preferences: { email_notifications: false } }),
      ],
      notifications: [mention(now - 20 * MIN)],
    });

    expect(await runSweep(c.ctx)).toEqual({ candidates: 1, sent: 0 });
    expect(c.scheduled.length).toBe(0);
  });

  test("a candidate whose items predate the last digest is never stamped as sent", async () => {
    const now = Date.now();
    // The notification sits in the sweep window, so this user IS a candidate,
    // and the last digest is older than the cooldown, so eligibility passes.
    // But that digest already covered this item, so the body build finds
    // nothing: no token, no stamp, no send.
    const c = sweepCtx({
      users: [user({ email_digest_last_sent_at: now - 35 * MIN })],
      notifications: [mention(now - 40 * MIN)],
    });

    expect(await runSweep(c.ctx)).toEqual({ candidates: 1, sent: 0 });
    expect(c.scheduled.length).toBe(0);
    expect(c.tables.users[0].email_digest_last_sent_at).toBe(now - 35 * MIN);
    expect(c.tables.users[0].email_unsub_token).toBeUndefined();
  });

  test("a blocked agent's pending decision leads the digest", async () => {
    const now = Date.now();
    const c = sweepCtx({
      users: [user()],
      session_decisions: [
        {
          _id: "session_decisions_1",
          user_id: ADA,
          status: "pending",
          question: "Ship the migration now or after backup?",
          options: [{ label: "now" }, { label: "after" }],
          blocking: true,
          conversation_id: "conversations_1",
          created_at: now - 20 * MIN,
        },
      ],
    });

    expect(await runSweep(c.ctx)).toEqual({ candidates: 1, sent: 1 });
    expect(c.scheduled[0].subject).toBe("An agent is blocked on your decision");
    expect(c.scheduled[0].sections[0].heading).toBe("Decisions waiting on you");
    expect(c.scheduled[0].sections[0].entries[0].linkLabel).toBe(
      "Answer — the agent is parked on this",
    );
  });

  test("a decision's email goes to its owner, not to the session's owner", async () => {
    const now = Date.now();
    const GRACE = "users_grace";
    const shared = {
      _id: "session_decisions_2",
      short_id: "sd-9",
      user_id: ADA,
      status: "pending",
      question: "Which buyer first?",
      options: [{ label: "Lloyds" }, { label: "Marex" }],
      blocking: false,
      conversation_id: "conversations_1",
      created_at: now - 20 * MIN,
      holder: { kind: "user", id: GRACE },
      holder_key: `user:${GRACE}`,
      asked_user_ids: [GRACE],
    };
    const c = sweepCtx({
      users: [
        user(),
        user({ _id: GRACE, email: "grace@example.com", name: "Grace" }),
      ],
      session_decisions: [shared],
      decision_inbox: [
        {
          _id: "decision_inbox_1",
          decision_id: shared._id,
          user_id: GRACE,
          status: "pending",
          created_at: shared.created_at,
        },
      ],
    });

    expect(await runSweep(c.ctx)).toEqual({ candidates: 1, sent: 1 });
    expect(c.scheduled.map((s) => s.to)).toEqual(["grace@example.com"]);
    expect(c.scheduled[0].sections[0].entries[0].title).toBe(
      "**Which buyer first?**",
    );
    expect(c.scheduled[0].sections[0].entries[0].url).toMatch(
      /\/decisions\/sd-9$/,
    );
  });

  test("a user with no email address is skipped", async () => {
    const now = Date.now();
    const c = sweepCtx({
      users: [user({ email: undefined })],
      notifications: [mention(now - 20 * MIN)],
    });

    expect(await runSweep(c.ctx)).toEqual({ candidates: 1, sent: 0 });
    expect(c.scheduled.length).toBe(0);
  });
});
