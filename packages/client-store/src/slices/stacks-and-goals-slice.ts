import {
  GOAL_IDLE_LIMIT_MS,
  GOAL_MAX_ROUNDS,
  GOAL_MAX_STALLS,
  GOAL_RESUME_RESET,
  goalCanPause,
  goalCanResume,
  sessionGoalOf,
} from "@codecast/messages/sessionGoal";
import { action, asyncAction } from "../mutative-middleware";

export type StackPolicyPatch = {
  auto_default_after_ms?: number;
  clear_auto_default?: boolean;
  due_at?: number;
  clear_due?: boolean;
  delegate?: string;
};

export type DecisionStackItem = {
  _id: string;
  short_id?: string;
  title: string;
  team_id?: string;
  scope_user_id?: string;
  owner_user_id: string;
  role_id?: string;
  policy: {
    auto_default_after_ms?: number;
    delegate_role_id?: string;
    due_at?: number;
  };
  status: "open" | "done";
  decision_ids: string[];
  client_key?: string;
  total: number;
  resolved: number;
  pending: number;
  next_decision_id?: string;
  next_short_id?: string;
  created_at: number;
  updated_at: number;
};

export type StacksAndGoalsSliceState = {
  decisionStacks: Record<string, DecisionStackItem>;
};

export type StacksAndGoalsSliceActions = {
  reorderStack: (stackId: string, decisionIds: string[]) => void;
  removeFromStack: (stackId: string, decisionId: string) => void;
  setStackPolicy: (
    stackId: string,
    args: StackPolicyPatch,
  ) => Promise<{ error?: string } | null | undefined>;
  createStackWith: (input: {
    title: string;
    decision_ids: string[];
    team_id?: string;
    client_key: string;
  }) => void;
  setSessionGoal: (
    conversationId: string,
    objective: string,
    clientKey: string,
  ) => void;
  pauseSessionGoal: (conversationId: string) => void;
  resumeSessionGoal: (conversationId: string) => void;
  clearSessionGoal: (conversationId: string) => void;
};

export type StacksAndGoalsSlice = StacksAndGoalsSliceState &
  StacksAndGoalsSliceActions;

type StacksAndGoalsDraft = {
  decisionStacks: Record<string, DecisionStackItem>;
  sessionDecisions: Record<string, { status?: string; stack_id?: string }>;
  sessionGoals: Record<string, any>;
  currentUser?: { _id?: string } | null;
};

export function createStacksAndGoalsSlice(): StacksAndGoalsSlice {
  return {
    decisionStacks: {},

    reorderStack: action(function (
      this: StacksAndGoalsDraft,
      stackId: string,
      decisionIds: string[],
    ) {
      const stack = this.decisionStacks[stackId];
      if (!stack) return;
      stack.decision_ids = decisionIds;
      stack.updated_at = Date.now();
    }) as StacksAndGoalsSliceActions["reorderStack"],

    setStackPolicy: asyncAction(function (
      this: StacksAndGoalsDraft,
      stackId: string,
      args: StackPolicyPatch,
    ) {
      const stack = this.decisionStacks[stackId];
      if (!stack) return;
      const next: Record<string, number | string | undefined> = {
        ...stack.policy,
      };
      let touched = false;
      if (args.clear_auto_default) {
        next.auto_default_after_ms = undefined;
        touched = true;
      } else if (args.auto_default_after_ms !== undefined) {
        next.auto_default_after_ms = args.auto_default_after_ms;
        touched = true;
      }
      if (args.clear_due) {
        next.due_at = undefined;
        touched = true;
      } else if (args.due_at !== undefined) {
        next.due_at = args.due_at;
        touched = true;
      }
      if (!touched) return;
      const policy: DecisionStackItem["policy"] = {};
      for (const key of Object.keys(next).sort())
        if (next[key] !== undefined) (policy as any)[key] = next[key];
      stack.policy = policy;
    }) as unknown as StacksAndGoalsSliceActions["setStackPolicy"],

    removeFromStack: action(function (
      this: StacksAndGoalsDraft,
      stackId: string,
      decisionId: string,
    ) {
      const stack = this.decisionStacks[stackId];
      if (stack) {
        stack.decision_ids = stack.decision_ids.filter(
          (id) => id !== decisionId,
        );
        stack.total = stack.decision_ids.length;
        stack.pending = Math.max(
          0,
          stack.pending -
            (this.sessionDecisions[decisionId]?.status === "pending" ? 1 : 0),
        );
        stack.updated_at = Date.now();
      }
      const row = this.sessionDecisions[decisionId];
      if (row && row.stack_id === stackId) row.stack_id = undefined;
    }) as StacksAndGoalsSliceActions["removeFromStack"],

    createStackWith: action(function (
      this: StacksAndGoalsDraft,
      input: {
        title: string;
        decision_ids: string[];
        team_id?: string;
        client_key: string;
      },
    ) {
      const now = Date.now();
      const me = String(this.currentUser?._id ?? "");
      const members = input.decision_ids.filter(
        (id) => this.sessionDecisions[id],
      );
      this.decisionStacks[input.client_key] = {
        _id: input.client_key,
        client_key: input.client_key,
        title: input.title,
        team_id: input.team_id,
        scope_user_id: input.team_id ? undefined : me,
        owner_user_id: me,
        policy: {},
        status: "open",
        decision_ids: members,
        total: members.length,
        resolved: members.filter(
          (id) => this.sessionDecisions[id]?.status !== "pending",
        ).length,
        pending: members.filter(
          (id) => this.sessionDecisions[id]?.status === "pending",
        ).length,
        created_at: now,
        updated_at: now,
      };
      for (const id of members)
        this.sessionDecisions[id].stack_id = input.client_key;
    }) as StacksAndGoalsSliceActions["createStackWith"],

    setSessionGoal: action(function (
      this: StacksAndGoalsDraft,
      conversationId: string,
      objective: string,
      clientKey: string,
    ) {
      const previous = sessionGoalOf(this.sessionGoals, conversationId);
      const now = Math.max(Date.now(), (previous?.created_at ?? 0) + 1);
      this.sessionGoals[clientKey] = {
        _id: clientKey,
        client_key: clientKey,
        conversation_id: conversationId,
        objective: objective.trim(),
        status: "active",
        rounds: 0,
        max_rounds: GOAL_MAX_ROUNDS,
        stalls: 0,
        max_stalls: GOAL_MAX_STALLS,
        idle_limit_ms: GOAL_IDLE_LIMIT_MS,
        last_activity_at: now,
        created_at: now,
        updated_at: now,
      };
    }) as StacksAndGoalsSliceActions["setSessionGoal"],

    pauseSessionGoal: action(function (
      this: StacksAndGoalsDraft,
      conversationId: string,
    ) {
      const goal = sessionGoalOf(this.sessionGoals, conversationId);
      if (!goal || !goalCanPause(goal)) return;
      goal.status = "paused";
      goal.reason = "Paused by the person";
    }) as StacksAndGoalsSliceActions["pauseSessionGoal"],

    resumeSessionGoal: action(function (
      this: StacksAndGoalsDraft,
      conversationId: string,
    ) {
      const goal = sessionGoalOf(this.sessionGoals, conversationId);
      if (!goal || !goalCanResume(goal)) return;
      Object.assign(goal, GOAL_RESUME_RESET);
    }) as StacksAndGoalsSliceActions["resumeSessionGoal"],

    clearSessionGoal: action(function (
      this: StacksAndGoalsDraft,
      conversationId: string,
    ) {
      const goal = sessionGoalOf(this.sessionGoals, conversationId);
      if (!goal || goal.status === "cleared") return;
      goal.status = "cleared";
    }) as StacksAndGoalsSliceActions["clearSessionGoal"],
  };
}
