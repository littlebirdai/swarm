import {
  approvesCommandRun,
  type CommandRun,
} from "@codecast/decisions/commandRun";
import {
  decisionAnswerLabel,
  formatDecisionAnswer,
} from "@codecast/decisions/decisionAnswers";
import { escalationTargetIds } from "@codecast/decisions/decisionEscalation";
import { advisoryAnswerOpen } from "@codecast/inbox/inboxMembership";
import { cardVerdictIndexes, type ChangeCard } from "@codecast/line/changeCard";
import type { Superseded } from "@codecast/line/superseded";
import type { SideAnswerRow } from "@codecast/sessions/sessionAsk";
import { teamMembersOf } from "@codecast/team/active-team";
import {
  decisionDraftKey,
  type QuestionResolutions,
} from "../../lib/decisionQueue";
import { getStoreRuntime } from "../store-runtime";
import type { DecisionRowStamps } from "../clientPrefsTypes";
import {
  decisionCommentStub,
  decisionCommentStubId,
  type DecisionCommentRow,
  type DecisionThreadItem,
} from "../decisionThreadTypes";
import { action, asyncAction, sync } from "../mutativeMiddleware";
import { windowOrgTree, type OrgSliceState } from "../orgSlice";
import { sideAnswerStub, sideAnswerStubId } from "../sideAnswerTypes";
import type { DecisionStackItem } from "./stacks-and-goals-slice";

export type DecisionOption = {
  label: string;
  description?: string;
  body_md?: string;
  evidence?: Array<{ label: string; url: string }>;
  cost?: string;
  risk?: string;
  page_slug?: string;
};

export type DecisionKind = "single" | "multi" | "rank" | "form";

export type DecisionAnswerInput =
  | { index?: number; text?: string; json?: any; presence?: string }
  | { dismiss: true };

export type DecisionFormField = {
  key: string;
  label: string;
  type: "text" | "number" | "select" | "bool";
  options?: string[];
};

export type DecisionHop = {
  role_id: string;
  recommendation?: number;
  note?: string;
  at: number;
  passed_at?: number;
};

export type DecisionParty = {
  kind: "user" | "role" | "policy";
  id: string;
  via?: string;
};

export type SessionDecisionItem = {
  _id: string;
  short_id?: string;
  conversation_id: string;
  session_id: string;
  user_id?: string;
  question: string;
  context_md?: string;
  options: DecisionOption[];
  report_slug?: string;
  card?: ChangeCard;
  run?: CommandRun;
  blocking: boolean;
  default_option?: number;
  impact?: number;
  impact_reason?: string;
  silent?: boolean;
  status: "pending" | "answered" | "dismissed" | "withdrawn";
  answer_index?: number;
  answer_text?: string;
  answer_json?: any;
  kind?: DecisionKind;
  category?: string;
  category_proposed?: string;
  doc_id?: string;
  form?: { fields: DecisionFormField[] };
  task_id?: string;
  station?: string;
  stack_id?: string;
  workflow_run_id?: string;
  gate_node_id?: string;
  trial?: boolean;
  holder?: { kind: "user" | "role"; id: string };
  holder_key?: string;
  passed_to?: {
    by?: string;
    id: string;
    kind: "user" | "role";
    note?: string;
  } | null;
  escalated?: { at: number; by: string; note: string; to: string[] } | null;
  in_queue?: boolean;
  line_workspace?: string;
  problem_severity?: number | null;
  asked_user_ids?: string[];
  hops?: DecisionHop[];
  answered_by?: DecisionParty;
  grant_id?: string;
  scope_keys?: string[];
  reopened_from?: { grant_id: string; answer_index?: number; at: number };
  created_at: number;
  asked_message_count?: number;
  updated_at?: number;
  resolved_at?: number;
  session_title?: string;
  project_path?: string;
} & DecisionRowStamps;

export type HandledDecisionItem = SessionDecisionItem & {
  role: {
    _id: string;
    short_id?: string;
    name: string;
    handle?: string;
    status?: string;
    host_user_id?: string;
  } | null;
  grant: {
    _id: string;
    role_id: string;
    category: string;
    scope_key: string;
    expires_at: number;
    revoked_at?: number;
  } | null;
};

export type DecisionDetailItem = {
  _id: string;
  decision: SessionDecisionItem;
  doc: {
    _id: string;
    title?: string;
    content?: string;
    updated_at?: number;
  } | null;
  task: {
    _id: string;
    short_id?: string;
    title: string;
    status?: string;
    status_id?: string;
    project_id?: string;
  } | null;
  stack: {
    _id: string;
    short_id?: string;
    title: string;
    decision_ids: string[];
    policy?: DecisionStackItem["policy"];
    status: string;
  } | null;
  ladder: Array<DecisionHop & { role: HandledDecisionItem["role"] }>;
  asked_users: Array<{ _id: string; name: string; avatar_url?: string }>;
  holder_role: HandledDecisionItem["role"];
  grant_offer: {
    role_id: string;
    role_name: string;
    category: string;
    scope_key: string;
    agreements: number;
    askers: number;
    may_grant: boolean;
  } | null;
  grant: HandledDecisionItem["grant"];
  superseded?: Superseded;
};

export type DecisionsSliceState = {
  sessionDecisions: Record<string, SessionDecisionItem>;
  handledDecisions: Record<string, HandledDecisionItem>;
  decisionDetails: Record<string, DecisionDetailItem>;
  decisionThreads: Record<string, DecisionThreadItem>;
  decisionComments: Record<string, DecisionCommentRow>;
  sideAnswers: Record<string, SideAnswerRow>;
  questionResolutions: QuestionResolutions;
};

export type DecisionsSliceActions = {
  askSideQuestion: (
    conversationId: string,
    question: string,
    clientId: string,
  ) => Promise<unknown>;
  dropSideAnswer: (clientId: string) => void;
  commentOnDecision: (
    decisionId: string,
    text: string,
    clientId: string,
    parentId?: string,
  ) => Promise<unknown>;
  dropDecisionComment: (clientId: string) => void;
  askDecisionSession: (
    decisionId: string,
    clientId: string,
  ) => Promise<unknown>;
  editDecisionComment: (commentId: string, text: string) => Promise<unknown>;
  deleteDecisionComment: (commentId: string) => Promise<unknown>;
  resolveDecisionThread: (decisionId: string, resolved: boolean) => void;
  answerDecision: (
    decisionId: string,
    answer: DecisionAnswerInput,
  ) => Promise<unknown>;
  adoptDecision: (decisionId: string) => void;
  startShip: (
    target: { kind: "task" | "conversation" | "pull_request"; id: string },
    clientKey: string,
    decisionId?: string,
  ) => void;
  reopenDecision: (decisionId: string) => void;
  passDecision: (
    decisionId: string,
    to: { kind: "user" | "role"; id: string },
    note?: string,
  ) => void;
  escalateDecision: (decisionId: string, note: string) => void;
  unassignDecision: (decisionId: string) => void;
  resolveSessionQuestion: (convId: string, opts?: { sends?: number }) => void;
};

export type DecisionsSlice = DecisionsSliceState & DecisionsSliceActions;

export type DecisionsSliceDeps = {
  dropDraft: (draft: any, id: string) => void;
  deliverDecisionAnswer: (conversationId: string, content: string) => void;
};

type DecisionsDraft = Pick<OrgSliceState, "orgTree" | "orgScope"> & {
  sessionDecisions: Record<string, SessionDecisionItem>;
  handledDecisions: Record<string, HandledDecisionItem>;
  decisionDetails: Record<string, DecisionDetailItem>;
  decisionThreads: Record<string, DecisionThreadItem>;
  decisionComments: Record<string, DecisionCommentRow>;
  sideAnswers: Record<string, SideAnswerRow>;
  questionResolutions: QuestionResolutions;
  sessions: Record<string, { message_count?: number }>;
  currentUser?: { _id?: string; name?: string } | null;
  teamMembers?: any[];
  clientState: { ui?: { active_team_id?: string | null } };
  shipTargets?: Record<string, any>;
};

export function mayAnswerFromDocument(
  detail: DecisionDetailItem,
  meId: string,
): boolean {
  return !!meId && !!detail;
}

export function answersForOthers(
  detail: DecisionDetailItem,
  meId: string,
): boolean {
  return (
    detail.decision.holder?.kind === "role" ||
    !detail.asked_users.some((u) => u._id === meId)
  );
}

export function adoptDecisionDraft(
  draft: DecisionsDraft,
  decisionId: string,
): void {
  const detail = draft.decisionDetails[decisionId];
  if (
    draft.sessionDecisions[decisionId] ||
    !detail ||
    !mayAnswerFromDocument(detail, String(draft.currentUser?._id ?? ""))
  )
    return;
  draft.sessionDecisions[decisionId] = { ...detail.decision };
}

export function answerDecisionDraft(
  draft: DecisionsDraft,
  decisionId: string,
  answer: DecisionAnswerInput,
  deps: DecisionsSliceDeps,
): void {
  const row = draft.sessionDecisions[decisionId];
  if (
    !row ||
    (row.status !== "pending" &&
      ("dismiss" in answer || !advisoryAnswerOpen(row)))
  )
    return;
  getStoreRuntime().cancelDraftWrite(decisionDraftKey(decisionId));
  deps.dropDraft(draft, decisionDraftKey(decisionId));
  const now = Date.now();
  if ("dismiss" in answer) {
    row.status = "dismissed";
    row.resolved_at = now;
    return;
  }
  row.status = "answered";
  row.answer_index =
    answer.index ?? (Array.isArray(answer.json) ? answer.json[0] : undefined);
  row.answer_text = answer.text;
  row.answer_json = answer.json;
  row.resolved_at = now;
  const answerText = decisionAnswerLabel(row, {
    answer_index: row.answer_index,
    answer_text: answer.text,
    answer_json: answer.json,
  });
  const content =
    answerText && !row.silent
      ? formatDecisionAnswer({
          id: decisionId,
          question: row.question,
          answer: answerText,
        })
      : undefined;
  const convId = row.conversation_id;
  const runs = !!row.run && approvesCommandRun(row, row.answer_index ?? -1);
  if (row.run?.state === "waiting")
    row.run = { ...row.run, state: runs ? "queued" : "skipped", at: now };
  if (content && !row.workflow_run_id && !runs) {
    queueMicrotask(() => {
      deps.deliverDecisionAnswer(convId, content);
    });
  }
}

export function rosterEscalationTargets(
  ownerId: string,
  people:
    | ReadonlyArray<{ user_id: string; reports_to_user_id?: string | null }>
    | null
    | undefined,
  members: ReadonlyArray<any> | null | undefined,
  byId?: string,
): string[] {
  const managerId = (people ?? []).find(
    (p) => String(p.user_id) === ownerId,
  )?.reports_to_user_id;
  return escalationTargetIds(
    ownerId,
    managerId,
    (members ?? []).map((m) => ({
      user_id: String(m._id),
      role: m.role,
      is_bot: m.is_bot,
    })),
    byId,
  );
}

export function createDecisionsSlice(deps: DecisionsSliceDeps): DecisionsSlice {
  return {
    sessionDecisions: {},
    handledDecisions: {},
    decisionDetails: {},
    decisionThreads: {},
    decisionComments: {},
    sideAnswers: {},
    questionResolutions: {},

    askSideQuestion: asyncAction(function (
      this: DecisionsDraft,
      conversationId: string,
      question: string,
      clientId: string,
    ) {
      const stub = sideAnswerStub({ conversationId, question, clientId });
      this.sideAnswers[stub._id] = stub;
    }) as unknown as DecisionsSliceActions["askSideQuestion"],

    dropSideAnswer: sync(function (this: DecisionsDraft, clientId: string) {
      delete this.sideAnswers[sideAnswerStubId(clientId)];
    }) as DecisionsSliceActions["dropSideAnswer"],

    resolveSessionQuestion: sync(function (
      this: DecisionsDraft,
      convId: string,
      opts?: { sends?: number },
    ) {
      const row = this.sessions[convId];
      this.questionResolutions[convId] = {
        at: Date.now(),
        message_count: (row?.message_count ?? 0) + (opts?.sends ?? 0),
      };
    }) as DecisionsSliceActions["resolveSessionQuestion"],

    answerDecision: action(function (
      this: DecisionsDraft,
      decisionId: string,
      answer: DecisionAnswerInput,
    ) {
      adoptDecisionDraft(this, decisionId);
      answerDecisionDraft(this, decisionId, answer, deps);
    }) as unknown as DecisionsSliceActions["answerDecision"],

    commentOnDecision: asyncAction(function (
      this: DecisionsDraft,
      decisionId: string,
      text: string,
      clientId: string,
      parentId?: string,
    ) {
      const me = this.currentUser as
        | { _id?: string; name?: string }
        | undefined;
      const stub = decisionCommentStub({
        decisionId,
        text,
        clientId,
        parentId,
        me,
      });
      this.decisionComments[stub._id] = stub;
    }) as unknown as DecisionsSliceActions["commentOnDecision"],

    dropDecisionComment: sync(function (
      this: DecisionsDraft,
      clientId: string,
    ) {
      delete this.decisionComments[decisionCommentStubId(clientId)];
    }) as DecisionsSliceActions["dropDecisionComment"],

    askDecisionSession: asyncAction(function (
      this: DecisionsDraft,
      decisionId: string,
      clientId: string,
    ) {
      const stub = decisionCommentStub({
        decisionId,
        text: "",
        clientId,
        me: undefined,
      });
      this.decisionComments[stub._id] = {
        ...stub,
        author_kind: "agent",
        agent_status: "thinking",
        author_name: "",
      };
    }) as unknown as DecisionsSliceActions["askDecisionSession"],

    editDecisionComment: asyncAction(function (
      this: DecisionsDraft,
      commentId: string,
      text: string,
    ) {
      const row = this.decisionComments[commentId];
      if (row) {
        row.content = text.trim();
        row.updated_at = Date.now();
      }
    }) as unknown as DecisionsSliceActions["editDecisionComment"],

    deleteDecisionComment: asyncAction(function (
      this: DecisionsDraft,
      commentId: string,
    ) {
      delete this.decisionComments[commentId];
    }) as unknown as DecisionsSliceActions["deleteDecisionComment"],

    resolveDecisionThread: action(function (
      this: DecisionsDraft,
      decisionId: string,
      resolved: boolean,
    ) {
      const now = Date.now();
      for (const row of Object.values(this.decisionComments))
        if (row.decision_id === decisionId)
          row.resolved_at = resolved ? now : undefined;
    }) as DecisionsSliceActions["resolveDecisionThread"],

    adoptDecision: sync(function (this: DecisionsDraft, decisionId: string) {
      adoptDecisionDraft(this, decisionId);
    }) as DecisionsSliceActions["adoptDecision"],

    startShip: action(
      function (
        this: DecisionsDraft,
        target: { kind: "task" | "conversation" | "pull_request"; id: string },
        clientKey: string,
        decisionId?: string,
      ) {
        if (decisionId) {
          const row = this.sessionDecisions[decisionId];
          const ship = row ? cardVerdictIndexes(row.options)?.ship : undefined;
          if (ship !== undefined)
            answerDecisionDraft(this, decisionId, { index: ship }, deps);
        }
        const key = `${target.kind}:${target.id}`;
        const slot = this.shipTargets as Record<string, any>;
        const prev = slot[key];
        slot[key] = {
          ...(prev ?? {
            _id: key,
            target,
            plan: null,
            pr_id: null,
            line: null,
          }),
          run: {
            id: clientKey,
            client_key: clientKey,
            procedure: prev?.plan?.procedure ?? null,
            conversation_id: null,
            short_id: null,
            decision_id: decisionId ?? null,
            workflow_run_id: null,
            created_at: Date.now(),
          },
        };
      },
      {
        targets: (_state, target) =>
          target.kind === "task" ? [`tasks:${target.id}`] : [],
      },
    ) as DecisionsSliceActions["startShip"],

    reopenDecision: action(function (this: DecisionsDraft, decisionId: string) {
      const row = this.sessionDecisions[decisionId];
      const me = String(this.currentUser?._id ?? "");
      if (row) {
        if (row.status !== "answered" || row.answered_by?.kind !== "role")
          return;
        row.status = "pending";
        row.answer_index = undefined;
        row.answer_text = undefined;
        row.answer_json = undefined;
        row.resolved_at = undefined;
        row.answered_by = undefined;
        row.reopened_from = row.grant_id
          ? {
              grant_id: row.grant_id,
              answer_index: row.answer_index,
              at: Date.now(),
            }
          : row.reopened_from;
        row.grant_id = undefined;
        row.holder = { kind: "user", id: me };
        row.holder_key = `user:${me}`;
        row.updated_at = Date.now();
      }
      delete this.handledDecisions[decisionId];
      const detail = this.decisionDetails[decisionId];
      if (detail && row) detail.decision = { ...row };
    }) as DecisionsSliceActions["reopenDecision"],

    passDecision: action(function (
      this: DecisionsDraft,
      decisionId: string,
      to: { kind: "user" | "role"; id: string },
      note?: string,
    ) {
      const row =
        this.sessionDecisions[decisionId] ??
        this.decisionDetails[decisionId]?.decision;
      if (!row || row.status !== "pending") return;
      const now = Date.now();
      const said = note?.trim();
      const me = String(this.currentUser?._id ?? "");
      row.passed_to = {
        by: me,
        id: to.id,
        kind: to.kind,
        ...(said ? { note: said } : {}),
      };
      row.escalated = null;
      if (to.kind === "user") row.in_queue = to.id === me;
      row.holder = { kind: to.kind, id: to.id };
      row.holder_key = `${to.kind}:${to.id}`;
      if (to.kind === "user") row.asked_user_ids = [to.id];
      else if (!(row.hops ?? []).some((h) => h.role_id === to.id))
        row.hops = [...(row.hops ?? []), { role_id: to.id, at: now }];
      row.updated_at = now;
      const detail = this.decisionDetails[decisionId];
      if (!detail) return;
      if (detail.decision !== row) detail.decision = { ...row };
      if (to.kind === "user") {
        const m = teamMembersOf(this).find((u: any) => String(u._id) === to.id);
        detail.asked_users = [
          { _id: to.id, name: m?.name ?? m?.email ?? "a teammate" },
        ];
        return;
      }
      const r = windowOrgTree(this)?.roles.find((x) => String(x._id) === to.id);
      const role = r
        ? {
            _id: String(r._id),
            short_id: r.short_id,
            name: r.name,
            handle: r.handle,
            status: r.status,
          }
        : null;
      detail.holder_role = role;
      if (!detail.ladder.some((h) => h.role_id === to.id))
        detail.ladder = [...detail.ladder, { role_id: to.id, at: now, role }];
    }) as DecisionsSliceActions["passDecision"],

    escalateDecision: action(function (
      this: DecisionsDraft,
      decisionId: string,
      note: string,
    ) {
      const row =
        this.sessionDecisions[decisionId] ??
        this.decisionDetails[decisionId]?.decision;
      const said = note.trim();
      if (!row || row.status !== "pending" || !said) return;
      const me = String(this.currentUser?._id ?? "");
      const owner = row.holder?.kind === "user" ? row.holder.id : me;
      const to = rosterEscalationTargets(
        owner,
        windowOrgTree(this)?.people,
        teamMembersOf(this),
        me,
      );
      const now = Date.now();
      row.escalated = { at: now, by: me, note: said, to };
      if (to.length) {
        row.passed_to = { by: me, id: to[0], kind: "user", note: said };
        row.holder = { kind: "user", id: to[0] };
        row.holder_key = `user:${to[0]}`;
        row.asked_user_ids = to;
      }
      row.in_queue = to.includes(me);
      row.updated_at = now;
      const detail = this.decisionDetails[decisionId];
      if (detail && detail.decision !== row) detail.decision = { ...row };
    }) as DecisionsSliceActions["escalateDecision"],

    unassignDecision: action(function (
      this: DecisionsDraft,
      decisionId: string,
    ) {
      const row = this.sessionDecisions[decisionId];
      if (!row || row.status !== "pending" || !row.passed_to) return;
      row.passed_to = null;
      row.escalated = null;
      row.updated_at = Date.now();
    }) as DecisionsSliceActions["unassignDecision"],
  };
}
