import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { act, type ReactNode } from "react";
import { DecisionStepperContext } from "../../hooks/useDecisionQueue";
import { useDecisionQueue } from "../../hooks/useDecisionQueue";
import { useQueueStepper } from "../../hooks/use-queue-stepper";
import type { QueueItem } from "../../lib/decisionQueue";
import { OPTION_ARM_MS } from "../../lib/numbered-option-keys";
import type { InboxSession } from "../../store/inboxStore";
import type { SessionDecisionItem } from "../../store/slices/decisions-slice";
import { mountWeb } from "../../test-helpers/mountWeb";
import { pendingApprovalCard } from "../../test-helpers/pending-approval-card";
import { pending } from "../../test-helpers/testConvex";
import { waitForDom } from "../../test-helpers/waitForDom";
import { FencedPlanApproval } from "../conversation/blocks/fenced-plan-approval";
import { PermissionStack } from "../permission-card";
import { SessionDecisionCard } from "../SessionDecisionCard";
import { ThemeContext } from "../ThemeProvider";

const ME = "m".repeat(32);
const conv = (letter: string) => letter.repeat(32) as Id<"conversations">;
const card = (letter: string) => letter.repeat(32) as Id<"pending_permissions">;

type Call = { action: string; args: unknown };

afterEach(() => setSystemTime());

function armPassed() {
  setSystemTime(new Date(Date.now() + OPTION_ARM_MS + 1000));
}

function permissionRow(
  conversationId: Id<"conversations">,
  id: Id<"pending_permissions">,
  extra: Record<string, unknown> = {},
) {
  return {
    ...pendingApprovalCard(conversationId, id),
    kind: "permission" as const,
    tool_name: "Bash",
    arguments_preview: "bun test",
    ...extra,
  };
}

function permissionItem(conversationId: string): QueueItem {
  return {
    key: `ask:${conversationId}`,
    source: "permission",
    conversationId,
    question: "Waiting on you",
    options: [],
    blocking: true,
    createdAt: 1,
  };
}

function inTriage(item: QueueItem, ui: ReactNode) {
  return (
    <DecisionStepperContext.Provider
      value={{
        position: 1,
        total: 1,
        onDone: () => {},
        onSkip: () => {},
        item,
      }}
    >
      {ui}
    </DecisionStepperContext.Provider>
  );
}

function modern(ui: ReactNode) {
  return (
    <ThemeContext.Provider
      value={{
        theme: "light",
        toggleTheme: () => {},
        visualStyle: "modern",
        setVisualStyle: () => {},
      }}
    >
      {ui}
    </ThemeContext.Provider>
  );
}

async function mountCards(
  ui: ReactNode,
  rows: unknown[],
  extra?: (store: any) => void,
) {
  const calls: Call[] = [];
  const owner = {};
  const web = await mountWeb(ui, {
    setup: (backend, store) => {
      backend.set(api.permissions.getPendingPermissions, pending);
      store.syncTable("pendingPermissions", rows as any, {});
      extra?.(store);
      store._setDispatch(
        async (action: string, args: unknown) => {
          calls.push({ action, args });
          return null;
        },
        { owner },
      );
    },
  });
  const close = async () => {
    web.store.getState()._clearDispatch(owner);
    await web.close();
  };
  return { ...web, calls, close };
}

function press(
  key: string,
  target: EventTarget = document.body,
  init: KeyboardEventInit = {},
) {
  return act(async () => {
    target.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...init,
      }),
    );
  });
}

const badges = (root: ParentNode) =>
  [...root.querySelectorAll("[data-option-key]")].map((b) => b.textContent);

const answers = (calls: Call[]) =>
  calls.filter(
    (c) =>
      c.action === "answerApprovalCard" ||
      c.action === "answerDecision" ||
      c.action === "resolveSessionQuestion",
  );

const C = conv("c");

test("each permission and plan card shows numbered keycaps and answers on its digit", async () => {
  const always = permissionRow(C, card("a"), {
    remember_allow: [{ permission: "bash", pattern: "bun test:*" }],
  });
  const single = await mountCards(
    inTriage(permissionItem(C), <PermissionStack permissions={[always]} />),
    [always],
  );
  try {
    expect(badges(single.container)).toEqual(["1", "2", "3"]);
    armPassed();
    await press("3");
    expect(answers(single.calls)).toEqual([
      {
        action: "answerApprovalCard",
        args: [always._id, { type: "deny" }, false],
      },
    ]);
  } finally {
    await single.close();
  }

  const modernRow = permissionRow(C, card("b"));
  const modernCard = await mountCards(
    modern(
      inTriage(
        permissionItem(C),
        <PermissionStack permissions={[modernRow]} />,
      ),
    ),
    [modernRow],
  );
  try {
    expect(
      modernCard.container.querySelector('[data-permission-card="modern"]'),
    ).not.toBeNull();
    expect(badges(modernCard.container)).toEqual(["1", "2"]);
    armPassed();
    await press("1");
    expect(answers(modernCard.calls)).toEqual([
      {
        action: "answerApprovalCard",
        args: [modernRow._id, { type: "allow" }, false],
      },
    ]);
  } finally {
    await modernCard.close();
  }

  const many = [permissionRow(C, card("d")), permissionRow(C, card("e"))];
  const stack = await mountCards(
    inTriage(permissionItem(C), <PermissionStack permissions={many} />),
    many,
  );
  try {
    expect(badges(stack.container)).toEqual(["1", "2"]);
    armPassed();
    await press("2");
    expect(answers(stack.calls).map((c) => c.args)).toEqual(
      many.map((row) => [row._id, { type: "deny" }, false]),
    );
  } finally {
    await stack.close();
  }

  const question = {
    ...pendingApprovalCard(C, card("f")),
    kind: "question" as const,
    tool_call_id: "plan-call",
  };
  const plan = await mountCards(
    inTriage(
      { ...permissionItem(C), source: "ask" },
      <FencedPlanApproval
        tool={{ id: "plan-call", name: "ExitPlanMode", input: "{}" } as any}
        plan="Ship it"
        conversationId={C}
      />,
    ),
    [question],
  );
  try {
    expect(badges(plan.container)).toEqual(["1", "2"]);
    armPassed();
    await press("1");
    expect(answers(plan.calls)).toEqual([
      {
        action: "answerApprovalCard",
        args: [question._id, { type: "option", option_id: "approve" }, false],
      },
    ]);
  } finally {
    await plan.close();
  }
});

test("outside triage a card takes its digits only once it holds focus", async () => {
  const row = permissionRow(C, card("a"));
  const web = await mountCards(<PermissionStack permissions={[row]} />, [row]);
  try {
    armPassed();
    await press("1");
    expect(answers(web.calls)).toEqual([]);
    const approve = [...web.container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Approve"),
    )!;
    approve.setAttribute("tabindex", "0");
    approve.focus();
    await press("1", approve);
    expect(answers(web.calls)).toHaveLength(1);
  } finally {
    await web.close();
  }
});

test("typing in a field, holding a modifier, or an open modal never answers a card", async () => {
  const row = permissionRow(C, card("a"));
  const web = await mountCards(
    inTriage(
      permissionItem(C),
      <>
        <PermissionStack permissions={[row]} />
        <input data-field="input" />
        <textarea data-field="textarea" />
        <select data-field="select">
          <option>1</option>
        </select>
        <div
          data-field="editable"
          contentEditable
          suppressContentEditableWarning
        >
          <span data-field="editable-child">note</span>
        </div>
      </>,
    ),
    [row],
  );
  try {
    armPassed();
    let presses = 0;
    const keys = [..."123456789", "y", "n", "r", "x", "s"];
    for (const field of [
      "input",
      "textarea",
      "select",
      "editable",
      "editable-child",
    ]) {
      const el = web.container.querySelector(`[data-field="${field}"]`)!;
      for (const key of keys) {
        await press(key, el);
        presses++;
      }
    }
    for (const mod of ["metaKey", "ctrlKey", "altKey", "shiftKey"])
      for (const key of "123") {
        await press(key, document.body, { [mod]: true });
        presses++;
      }
    const modal = document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    for (const key of "123") {
      await press(key);
      presses++;
    }
    modal.remove();
    expect(presses).toBe(5 * keys.length + 12 + 3);
    expect(answers(web.calls)).toEqual([]);
    await press("1");
    expect(answers(web.calls)).toHaveLength(1);
  } finally {
    await web.close();
  }
});

test("a disabled option and a card that just came into view hold their digits", async () => {
  const inFlight = permissionRow(C, card("a"), { answer_pending: true });
  const refused = permissionRow(conv("d"), card("b"), {
    answerer: { can_answer: false, name: "Owner" },
  });
  for (const row of [inFlight, refused]) {
    const web = await mountCards(
      inTriage(
        permissionItem(row.conversation_id),
        <PermissionStack permissions={[row]} />,
      ),
      [row],
    );
    try {
      armPassed();
      await press("1");
      await press("2");
      expect(answers(web.calls)).toEqual([]);
    } finally {
      await web.close();
    }
  }

  const fresh = permissionRow(C, card("c"));
  const web = await mountCards(
    inTriage(permissionItem(C), <PermissionStack permissions={[fresh]} />),
    [fresh],
  );
  try {
    await press("1");
    expect(answers(web.calls)).toEqual([]);
    armPassed();
    await press("1", document.body, { repeat: true });
    expect(answers(web.calls)).toEqual([]);
    await press("1");
    expect(answers(web.calls)).toHaveLength(1);
  } finally {
    await web.close();
  }
});

function TriageFixture() {
  const queue = useDecisionQueue();
  const { current, stepper } = useQueueStepper(queue, {});
  if (!current || !stepper) return <div data-triage-empty />;
  return (
    <DecisionStepperContext.Provider value={stepper}>
      <div data-triage-card={current.key}>
        <SessionDecisionCard
          key={current.key}
          item={current}
          stepper={stepper}
        />
      </div>
    </DecisionStepperContext.Provider>
  );
}

const session = (id: string, extra: Partial<InboxSession> = {}) =>
  ({
    _id: id,
    session_id: `s-${id}`,
    title: `Session ${id[0]}`,
    started_at: 1,
    updated_at: 1,
    agent_type: "claude_code",
    message_count: 1,
    is_idle: true,
    has_pending: false,
    agent_status: "idle",
    ...extra,
  }) as InboxSession;

const decision = (
  id: string,
  conversationId: string,
  createdAt: number,
  options: string[],
): SessionDecisionItem => ({
  _id: id,
  conversation_id: conversationId,
  session_id: `s-${conversationId}`,
  status: "pending",
  question: `Question ${id}`,
  options: options.map((label) => ({ label })),
  blocking: true,
  created_at: createdAt,
});

test("a mixed queue triages by keys alone and each answer lands on the next card", async () => {
  const skip = conv("s");
  const perm = conv("p");
  const pick = conv("q");
  const reply = conv("r");
  const row = permissionRow(perm, card("p"));
  const decisions = [
    decision("d-skip", skip, 1000, ["Keep", "Drop"]),
    decision("d-pick", pick, 3000, ["Left", "Right"]),
    decision("d-reply", reply, 4000, ["Yes", "No"]),
  ];
  const sessions = [
    session(skip),
    session(perm, { agent_status: "permission_blocked", updated_at: 2000 }),
    session(pick),
    session(reply),
  ];
  const web = await mountWeb(<TriageFixture />, {
    path: "/decisions",
    setup: (backend, store) => {
      backend.set(api.permissions.getPendingPermissions, pending);
      backend.set(api.sessionDecisions.get, pending);
      backend.set(api.sessionDecisions.getWithDoc, pending);
      backend.set(api.decisionThread.thread, pending);
      store.syncTable("currentUser", { _id: ME } as any);
      store.syncTable("sessions", sessions as any, {});
      store.syncTable("sessionDecisions", decisions as any, {});
      store.syncTable("pendingPermissions", [row] as any, {});
    },
  });
  const calls: Call[] = [];
  const owner = {};
  web.store.getState()._setDispatch(
    async (action: string, args: unknown) => {
      calls.push({ action, args });
      return null;
    },
    { owner },
  );
  const showing = () =>
    web.container
      .querySelector("[data-triage-card]")
      ?.getAttribute("data-triage-card");
  const keystrokes: string[] = [];
  const key = async (k: string, target?: EventTarget) => {
    keystrokes.push(k);
    await press(k, target);
  };
  try {
    expect(showing()).toBe("decide:d-skip");
    await key("s");
    expect(showing()).toBe(`ask:${perm}`);
    expect(badges(web.container)).toEqual(["1", "2"]);
    armPassed();
    await key("1");
    expect(answers(calls).at(-1)).toEqual({
      action: "answerApprovalCard",
      args: [row._id, { type: "allow" }, false],
    });
    await act(async () => {
      web.store
        .getState()
        .syncTable(
          "sessions",
          [session(perm, { agent_status: "working", is_idle: false })] as any,
          {},
        );
      web.store
        .getState()
        .syncTable(
          "pendingPermissions",
          [{ ...row, status: "approved" }] as any,
          {},
        );
    });
    await act(() =>
      waitForDom(web.container, () => showing() === "decide:d-pick"),
    );
    expect(showing()).toBe("decide:d-pick");
    await key("2");
    expect(showing()).toBe("decide:d-reply");
    await key("r");
    const box = web.container.querySelector("textarea")!;
    expect(box).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(box, "ship 1 of 2");
      box.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await key("Enter", box);
    expect(showing()).toBe("decide:d-skip");
    await key("x");
    expect(web.container.querySelector("[data-triage-empty]")).not.toBeNull();
    expect(keystrokes).toEqual(["s", "1", "2", "r", "Enter", "x"]);
    expect(
      answers(calls).map((c) =>
        c.action === "answerDecision"
          ? [c.action, (c.args as unknown[])[0]]
          : [c.action],
      ),
    ).toEqual([
      ["answerApprovalCard"],
      ["answerDecision", "d-pick"],
      ["answerDecision", "d-reply"],
      ["answerDecision", "d-skip"],
    ]);
  } finally {
    web.store.getState()._clearDispatch(owner);
    await web.close();
  }
});
