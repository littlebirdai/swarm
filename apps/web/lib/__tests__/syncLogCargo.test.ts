import { describe, expect, test } from "bun:test";
import { ENRICH_TRIGGER_FIELDS, planCargoApply } from "../syncLogCargo";

// Pure adapter from raw log cargo to store row fields (sync-log-cargo E6/E7).

describe("planCargoApply — tasks/docs/plans/projects", () => {
  test("raw fields land as-is; unset passes through", () => {
    const p = planCargoApply(
      "tasks",
      { patch: { title: "t", status: "done" }, unset: ["closed_at"] },
      { _id: "t1" },
    );
    expect(p.fields).toEqual({ title: "t", status: "done" });
    expect(p.unset).toEqual(["closed_at"]);
    expect(p.refetch).toBe(false);
  });
  test("partial cargo and enrichment triggers request a refetch, fields still apply", () => {
    expect(
      planCargoApply("tasks", { patch: { title: "x" }, partial: true }, {})
        .refetch,
    ).toBe(true);
    const p = planCargoApply("tasks", { patch: { plan_id: "p9" } }, {});
    expect(p.fields).toEqual({ plan_id: "p9" });
    expect(p.refetch).toBe(true);
    expect(ENRICH_TRIGGER_FIELDS.docs.has("plan_id")).toBe(true);
  });
  test("a trigger field re-shipped with its UNCHANGED value does not refetch (coalesced/full cargo)", () => {
    const existing = { _id: "t1", plan_id: "p9", title: "old" };
    expect(
      planCargoApply(
        "tasks",
        { patch: { plan_id: "p9", title: "new" }, full: true },
        existing,
      ).refetch,
    ).toBe(false);
    expect(
      planCargoApply(
        "tasks",
        { patch: { plan_id: "p10", title: "new" } },
        existing,
      ).refetch,
    ).toBe(true);
    expect(
      planCargoApply("tasks", { patch: {}, unset: ["plan_id"] }, existing)
        .refetch,
    ).toBe(true);
    expect(
      planCargoApply("tasks", { patch: {}, unset: ["plan_id"] }, { _id: "t1" })
        .refetch,
    ).toBe(false);
  });
  test("tasks: session_count derives from conversation_ids; last_comment_at (a joined comment) refetches", () => {
    expect(
      planCargoApply("tasks", { patch: { conversation_ids: ["a", "b"] } }, {})
        .fields.session_count,
    ).toBe(2);
    expect(
      planCargoApply(
        "tasks",
        { patch: { updated_at: 5, last_comment_at: 5 } },
        {},
      ).refetch,
    ).toBe(true);
    expect(
      planCargoApply("tasks", { patch: { updated_at: 5, title: "t" } }, {})
        .refetch,
    ).toBe(false);
  });
  test("docs: an omitted content change refetches only for plan-mode docs (display_title derives from the body)", () => {
    expect(
      planCargoApply(
        "docs",
        { patch: {}, omitted: ["content"] },
        { source: "plan_mode" },
      ).refetch,
    ).toBe(true);
    expect(
      planCargoApply(
        "docs",
        { patch: {}, omitted: ["content"] },
        { source: "manual" },
      ).refetch,
    ).toBe(false);
  });
  test("docs/plans: team_id derives from workspace (the list channels stamp the effective team)", () => {
    expect(
      planCargoApply("docs", { patch: { workspace: "team:T" } }, {}).fields
        .team_id,
    ).toBe("T");
    const personal = planCargoApply(
      "plans",
      { patch: { workspace: "user:u1" } },
      {},
    );
    expect(personal.fields.team_id).toBeUndefined();
    expect(personal.unset).toContain("team_id");
    const moved = planCargoApply(
      "tasks",
      { patch: { workspace: "team:T", project_id: "p1" } },
      { workspace: "team:T", home_scope: "dir:T" },
    );
    expect(moved.fields.home_scope).toBe("project:p1");
    const sticky = planCargoApply(
      "tasks",
      { patch: { project_id: "p1", title: "x" } },
      { workspace: "team:T", project_id: "p1", home_scope: "channel:CH1" },
    );
    expect("home_scope" in sticky.fields).toBe(false);
    expect(sticky.unset).not.toContain("home_scope");
    const stickyNoWorkspace = planCargoApply(
      "tasks",
      { patch: { project_id: "p1", title: "x" } },
      { project_id: "p1", home_scope: "channel:CH1" },
    );
    expect(stickyNoWorkspace.unset).not.toContain("home_scope");
    const movedPersonal = planCargoApply(
      "tasks",
      { patch: { home_scope: "user:u1" }, unset: ["workspace", "team_id"] },
      { workspace: "team:T1", team_id: "T1", home_scope: "dir:T1" },
    );
    expect(movedPersonal.fields.home_scope).toBe("user:u1");
    const unlinked = planCargoApply(
      "tasks",
      {
        patch: { workspace: "team:T", home_scope: "dir:T" },
        unset: ["project_id"],
      },
      { workspace: "team:T", project_id: "p1", home_scope: "project:p1" },
    );
    expect(unlinked.fields.home_scope).toBe("dir:T");
    const retitled = planCargoApply(
      "tasks",
      { patch: { title: "x" } },
      { workspace: "team:T", home_scope: "channel:c1" },
    );
    expect("home_scope" in retitled.fields).toBe(false);
    expect(retitled.unset).not.toContain("home_scope");
    const explicit = planCargoApply(
      "tasks",
      { patch: { project_id: "p1", home_scope: "channel:c1" } },
      { workspace: "team:T", home_scope: "dir:T" },
    );
    expect(explicit.fields.home_scope).toBe("channel:c1");
    expect(explicit.unset).not.toContain("home_scope");
  });
});

describe("planCargoApply — sessions adapter", () => {
  test("fact fields are never written (the liveness overlay is the single writer)", () => {
    const p = planCargoApply(
      "sessions",
      {
        patch: {
          title: "t",
          updated_at: 9,
          message_count: 3,
          agent_status: "working",
        },
      },
      { updated_at: 1 },
    );
    expect(p.fields).toEqual({ title: "t" });
  });
  test("renames and null normalization", () => {
    const p = planCargoApply(
      "sessions",
      {
        patch: {
          has_pending_messages: true,
          unresolved_comment_count: 2,
          last_message_preview: "hi",
          loop_state: { status: "stopped" },
        },
        unset: ["subtitle"],
      },
      {},
    );
    expect(p.fields).toMatchObject({
      has_pending: true,
      open_comment_threads: 2,
      last_user_message: "hi",
      loop_state: null,
      subtitle: null,
    });
    expect(p.unset).toEqual([]); // sessions null instead of delete
  });
  test("the stream fields of a message flush land on the inbox row", () => {
    const p = planCargoApply(
      "sessions",
      {
        patch: {
          last_message_preview: "Ship it",
          model: "claude-sonnet-5-5",
          effort: "high",
          image_preview_url: "https://example.invalid/i.png",
        },
      },
      {},
    );
    expect(p.fields).toMatchObject({
      last_user_message: "Ship it",
      model: "claude-sonnet-5-5",
      effort: "high",
      image_preview_url: "https://example.invalid/i.png",
    });
    expect(p.refetch).toBe(false);
  });
  test("derived twins recompute from the merged row with the shared helpers", () => {
    const existing = {
      updated_at: 100,
      inbox_rest: "dormant",
      inbox_rest_at: null,
    };
    let p = planCargoApply(
      "sessions",
      { patch: { inbox_pinned_at: 5 } },
      existing,
    );
    expect(p.fields.is_pinned).toBe(true);
    p = planCargoApply(
      "sessions",
      { patch: { inbox_pinned_at: null } },
      existing,
    );
    expect(p.fields.is_pinned).toBe(false);
    p = planCargoApply("sessions", { patch: { inbox_rest_at: 200 } }, existing);
    expect(p.fields.user_rest).toBe("dormant"); // 200 >= updated_at 100
    p = planCargoApply("sessions", { patch: { inbox_rest_at: 50 } }, existing);
    expect(p.fields.user_rest).toBe(null);
    p = planCargoApply(
      "sessions",
      { patch: { settle_verdict: "done", settle_verdict_at: 150 } },
      existing,
    );
    expect(p.fields.settle_verdict).toBe("done");
    p = planCargoApply(
      "sessions",
      { patch: { settle_verdict: "done", settle_verdict_at: 50 } },
      existing,
    );
    expect(p.fields.settle_verdict).toBeNull();
    p = planCargoApply(
      "sessions",
      { patch: { inbox_deferred_at: 150 } },
      existing,
    );
    expect(p.fields.is_deferred).toBe(true);
  });
  // ct-56050: a raw column the base feeders never write rode in on cargo and
  // the next list or byIds push removed it, so the row flapped.
  test("only the inbox row's fields land; other raw columns are dropped, twins still derive", () => {
    const p = planCargoApply(
      "sessions",
      {
        patch: {
          title: "t",
          title_gen_scheduled_at: 9,
          persistent: true,
          short_id: "jx7abcd",
          title_is_custom: true,
          pending_kill_generation: 1,
          settle_verdict: "done",
          settle_verdict_at: 150,
          inbox_deferred_at: 150,
        },
        unset: ["last_message_role", "subtitle"],
      },
      { updated_at: 100 },
    );
    expect(p.fields).toEqual({
      title: "t",
      subtitle: null,
      settle_verdict: "done",
      inbox_deferred_at: 150,
      is_deferred: true,
    });
  });
  test("a status that byIds would omit forces the refetch that prunes it", () => {
    expect(
      planCargoApply("sessions", { patch: { status: "deleted" } }, {}).refetch,
    ).toBe(true);
    expect(
      planCargoApply("sessions", { patch: { status: "active" } }, {}).refetch,
    ).toBe(false);
    expect(
      planCargoApply("sessions", { patch: { status: "completed" } }, {})
        .refetch,
    ).toBe(false);
    expect(
      planCargoApply("sessions", { patch: { title: "x" } }, {}).refetch,
    ).toBe(false);
  });
  test("a new join stamp refetches the row once and a re-shipped stamp does not", () => {
    const cargo = { patch: { joins_changed_at: 7 } };
    expect(
      planCargoApply("sessions", cargo, { joins_changed_at: 6 }).refetch,
    ).toBe(true);
    const plan = planCargoApply("sessions", cargo, { joins_changed_at: 7 });
    expect(plan.refetch).toBe(false);
    expect(plan.fields.joins_changed_at).toBe(7);
  });
  test("an owner or nesting change refetches the joined chip and the child shape", () => {
    for (const patch of [
      { owner_user_id: "u2" },
      { parent_conversation_id: "p1" },
      { is_subagent: true },
      { handed_off_to_conversation_id: "c2" },
    ])
      expect(planCargoApply("sessions", { patch }, {}).refetch).toBe(true);
  });
});
