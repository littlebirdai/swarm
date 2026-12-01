import { useContext, useRef, useState } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { useEventListener } from "../hooks/useEventListener";
import { Id } from "@codecast/convex/convex/_generated/dataModel";
import { MenuKeyCaps } from "./KeyboardShortcutsHelp";
import { matchesAction } from "../shortcuts";
import { useInboxStore } from "../store/inboxStore";
import {
  type ApprovalAnswerer,
  promptAnswererLabel,
  submitApprovalAnswer,
} from "../store/approval-card-actions";
import { formatToolName } from "@codecast/render/toolNames";
import {
  permissionSourceTags,
  removalCountLabel,
  type PermissionRemoval,
} from "@codecast/render/permissionCardStyle";
import {
  permissionRuleLabel,
  type PermissionRuleRequest,
} from "@codecast/policy/permissionRules";
import { useIsModernStyle } from "../hooks/useVisualStyle";
import { ModernPermissionStack } from "./conversation/ModernPermissionStack";
import { DecisionStepperContext } from "../hooks/useDecisionQueue";
import {
  useNumberedOptionKeys,
  type NumberedOption,
} from "../hooks/use-numbered-option-keys";
import { OptionKeyBadge } from "./option-key-badge";
import { cardKeyContextAllowed } from "../lib/numbered-option-keys";

/**
 * The tool a permission asks for. Formatted (an MCP id like
 * `mcp__claude-in-chrome__javascript_tool` is ~250px raw) and allowed to
 * truncate, so beside the Approve/Deny buttons in a narrow pane it yields
 * width instead of crushing the preview to one letter per line.
 */
export function ToolName({
  name,
  className = "",
}: {
  name: string;
  className?: string;
}) {
  return (
    <span
      title={name}
      className={`min-w-0 max-w-[40%] truncate font-mono text-sol-text-muted ${className}`}
    >
      {formatToolName(name)}
    </span>
  );
}

// Tools whose "permission" row is really a UI affordance, not a request to run
// something: the agent is asking a question or moving a task, and the prompt is
// answered by its own card. Surfacing them as Approve/Deny would double-ask.
// Shared by the conversation footer and the decision queue so the two surfaces
// can never disagree about what counts as a real permission request.
export const PERMISSION_SKIP_TOOLS: ReadonlySet<string> = new Set([
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
  "TaskCreate",
  "TaskUpdate",
  "TaskList",
  "TaskGet",
]);

export type Permission = Omit<
  PermissionViewItem<Id<"pending_permissions">>,
  never
> & {
  conversation_id?: string;
  kind?: string;
  answer_pending?: boolean;
  fenced_prompt_turn_id?: string;
  created_at: number;
  responded_at?: number;
};

/** The fields the view renders. A real row satisfies it, and so does a fixture with a plain string id. */
export type PermissionViewItem<PId extends string = string> = {
  _id: PId;
  answerer?: ApprovalAnswerer;
  fenced_prompt_id?: string;
  tool_name: string;
  arguments_preview?: string;
  status: "pending" | "approved" | "denied" | "cancelled";
  remember_allow?: Array<{ permission: string; pattern: string }>;
  /** The subagent that asked, by type; absent when the session's own agent did. */
  subagent_type?: string;
  /** That subagent's own conversation: its steps up to this call. */
  subagent_conversation_id?: string;
  /** Claude Code's built-in safety check asked (it still asks in bypass mode). */
  safety_check?: boolean;
  /** The agent's own one-line account of the call. */
  intent?: string;
  /** What each rm in the call would delete, read from the disk when it asked. */
  removals?: PermissionRemoval[];
  /** The call in codecast's rule terms: "Always allow" keeps its `always` patterns. */
  rule_request?: PermissionRuleRequest;
};

/** What the call is for and what it would delete: the two things a person
 *  needs to answer it, above the raw command. */
export function PermissionContext({
  permission,
}: {
  permission: Pick<PermissionViewItem, "intent" | "removals">;
}) {
  const removals = permission.removals ?? [];
  if (!permission.intent && removals.length === 0) return null;
  return (
    <div className="px-2.5 pb-1 space-y-0.5 whitespace-normal">
      {permission.intent && (
        <div data-permission-intent className="text-[12px] text-sol-text">
          {permission.intent}
        </div>
      )}
      {removals.map((r, i) => (
        <div
          key={i}
          data-permission-removal
          className="flex items-baseline gap-2 text-meta font-mono min-w-0"
        >
          <span className="text-sol-red flex-shrink-0">rm</span>
          <span className="text-sol-text truncate min-w-0" title={r.target}>
            {r.target}
          </span>
          <span
            className={`flex-shrink-0 font-sans ${r.note ? "text-sol-text-dim italic" : r.files || r.dirs ? "text-sol-red" : "text-sol-text-dim"}`}
          >
            {removalCountLabel(r)}
          </span>
        </div>
      ))}
    </div>
  );
}

/** Who is asking, beside the tool name (permissionSourceTags). */
export function PermissionSourceTag({
  permission,
  className = "text-meta",
}: {
  permission: Pick<
    PermissionViewItem,
    "subagent_type" | "subagent_conversation_id" | "safety_check" | "answerer"
  >;
  className?: string;
}) {
  const tags = permissionSourceTags(permission);
  const answerLabel = promptAnswererLabel(permission.answerer);
  if (tags.length === 0 && !answerLabel) return null;
  const subagentConv = permission.subagent_conversation_id;
  return (
    <span
      className={`flex items-center gap-1.5 whitespace-nowrap flex-shrink-0 ${className}`}
    >
      {answerLabel && (
        <span className="text-sol-text-muted">{answerLabel}</span>
      )}
      {tags.map((t) => {
        const tone =
          t.kind === "subagent"
            ? "bg-sol-violet/12 text-sol-violet"
            : "bg-sol-orange/12 text-sol-orange";
        // The subagent's own conversation holds what it did before asking;
        // the parent thread shows only the Task call that started it.
        return t.kind === "subagent" && subagentConv ? (
          <Link
            key={t.kind}
            href={`/conversation/${subagentConv}`}
            data-permission-source={t.kind}
            data-permission-subagent-link
            className={`inline-flex items-center gap-0.5 px-1 rounded ${tone} hover:bg-sol-violet/25 transition-colors`}
          >
            {t.label}
            <ArrowUpRight className="w-2.5 h-2.5" />
          </Link>
        ) : (
          <span
            key={t.kind}
            data-permission-source={t.kind}
            className={`px-1 rounded ${tone}`}
          >
            {t.label}
          </span>
        );
      })}
    </span>
  );
}

export function alwaysAllowLabels(
  permission: Pick<PermissionViewItem, "remember_allow">,
): string[] {
  return (permission.remember_allow ?? []).map(permissionRuleLabel);
}

const DENY_CLASS =
  "px-2.5 py-0.5 text-meta font-medium whitespace-nowrap rounded border border-sol-red/30 text-sol-text-dim hover:bg-sol-red hover:text-sol-bg transition-colors disabled:opacity-40 disabled:pointer-events-none";

/** Approves and keeps the rules, each named as its own chip on the button,
 *  so a compound command shows every rule it grants. */
function AlwaysAllowButton({
  permission,
  onAlwaysAllow,
  className = "",
  badge,
}: {
  permission: PermissionViewItem;
  onAlwaysAllow?: (id: string) => void;
  className?: string;
  badge?: number;
}) {
  const rules = alwaysAllowLabels(permission);
  if (!onAlwaysAllow || rules.length === 0) return null;
  return (
    <button
      onClick={() => onAlwaysAllow(permission._id)}
      title={rules.join("\n")}
      data-always-allow
      className={`flex min-w-0 max-w-[24rem] items-center gap-1 overflow-hidden py-0.5 text-meta font-medium whitespace-nowrap rounded border border-sol-green/30 text-sol-green hover:bg-sol-green hover:text-sol-bg transition-colors ${className}`}
    >
      {badge !== undefined && <OptionKeyBadge n={badge} />}
      <span className="shrink-0">Always allow</span>
      {rules.map((r) => (
        <span
          key={r}
          data-always-allow-rule
          className="min-w-0 truncate rounded bg-sol-green/12 px-1 font-mono font-normal"
        >
          {r}
        </span>
      ))}
    </button>
  );
}

/** The reason a denial sends the model, typed under the row Deny opened it on.
 *  Enter denies (with or without a reason); Escape puts the buttons back. */
function DenyReason({
  onDeny,
  onCancel,
  canRemember,
}: {
  onDeny: (message?: string, remember?: boolean) => void;
  canRemember?: boolean;
  onCancel: () => void;
}) {
  const [reason, setReason] = useState("");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onDeny(reason.trim() || undefined);
      }}
      className="flex items-center gap-1.5 px-2.5 pb-1.5"
    >
      <input
        autoFocus
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        }}
        placeholder="Tell the agent why (optional)"
        aria-label="Reason for denying"
        className="flex-1 min-w-0 px-2 py-0.5 text-meta font-mono rounded border border-sol-border/40 bg-transparent text-sol-text placeholder:text-sol-text-dim focus:outline-none focus:border-sol-red/50"
      />
      <button type="submit" className={DENY_CLASS}>
        Deny
      </button>
      {canRemember && (
        <button
          type="button"
          className={DENY_CLASS}
          onClick={() => onDeny(reason.trim() || undefined, true)}
        >
          Always deny
        </button>
      )}
    </form>
  );
}

export function PermissionRow({
  permission,
  onApprove,
  onDeny,
  onAlwaysAllow,
  isExpanded,
  onToggleExpand,
  showToolName,
  inflight = false,
}: {
  permission: PermissionViewItem;
  onApprove: () => void;
  onDeny: (message?: string, remember?: boolean) => void;
  onAlwaysAllow?: (id: string) => void;
  isExpanded: boolean;
  onToggleExpand: () => void;
  showToolName: boolean;
  inflight?: boolean;
}) {
  const [denying, setDenying] = useState(false);
  if (permission.status !== "pending") return null;

  const preview = permission.arguments_preview;
  const blocked = inflight || permission.answerer?.can_answer === false;

  return (
    <div className="group hover:bg-sol-yellow/[0.04] transition-colors">
      <div className="flex items-center gap-2 py-1 px-2">
        {showToolName && (
          <ToolName
            name={permission.tool_name}
            className="text-meta font-semibold"
          />
        )}
        <PermissionSourceTag permission={permission} />
        {/* Collapsed, the preview is one truncated line beside the buttons;
            expanded, it moves to its own full-width line below, since the
            space beside the buttons can be a few characters wide. */}
        {preview && (
          <button onClick={onToggleExpand} className="flex-1 min-w-0 text-left">
            <span className="text-meta font-mono text-sol-text-dim block truncate">
              {isExpanded ? "hide" : preview}
            </span>
          </button>
        )}
        {!preview && <span className="flex-1" />}
        <div className="flex items-center gap-1 flex-shrink-0">
          <button
            disabled={blocked}
            onClick={onApprove}
            className="px-2 py-0.5 text-meta font-medium whitespace-nowrap rounded border border-sol-green/40 text-sol-green hover:bg-sol-green hover:text-sol-bg transition-colors"
          >
            Approve
          </button>
          <AlwaysAllowButton
            permission={permission}
            onAlwaysAllow={onAlwaysAllow}
            className="px-2"
          />
          {!denying && (
            <button
              disabled={blocked}
              onClick={() => setDenying(true)}
              className="px-2 py-0.5 text-meta font-medium whitespace-nowrap rounded border border-sol-red/30 text-sol-text-dim hover:bg-sol-red hover:text-sol-bg transition-colors"
            >
              Deny
            </button>
          )}
        </div>
      </div>
      <PermissionContext permission={permission} />
      {denying && !blocked && (
        <DenyReason
          onDeny={onDeny}
          canRemember={!!permission.rule_request}
          onCancel={() => setDenying(false)}
        />
      )}
      {preview && isExpanded && (
        <button
          onClick={onToggleExpand}
          className="block w-full px-2 pb-1.5 -mt-0.5 text-left"
        >
          <span className="text-meta font-mono text-sol-text-dim block whitespace-pre-wrap break-words">
            {preview}
          </span>
        </button>
      )}
    </div>
  );
}

export function PermissionStack({
  permissions,
}: {
  permissions: Permission[];
}) {
  const pending = permissions.filter(
    (card) => card.kind === "permission" && card.status === "pending",
  );
  const waiting = new Set(
    pending.filter((card) => card.answer_pending).map((card) => card._id),
  );
  const blocked = (card: Permission) =>
    waiting.has(card._id) || card.answerer?.can_answer === false;
  const decide = (
    id: Id<"pending_permissions">,
    answer: { type: "allow" } | { type: "deny"; message?: string },
    remember = false,
  ) => {
    const card = pending.find((row) => row._id === id);
    if (card && !blocked(card))
      submitApprovalAnswer(useInboxStore.getState(), id, answer, remember);
  };
  const handleApprove = (id: Id<"pending_permissions">) =>
    decide(id, { type: "allow" });
  const handleDeny = (
    id: Id<"pending_permissions">,
    message?: string,
    remember?: boolean,
  ) => decide(id, { type: "deny", ...(message && { message }) }, remember);
  const handleApproveAll = () => {
    for (const card of pending) handleApprove(card._id);
  };
  const handleDenyAll = () => {
    for (const card of pending) handleDeny(card._id);
  };

  const stepper = useContext(DecisionStepperContext);
  const scope = useRef<HTMLDivElement>(null);
  const first = pending[0];
  const triage =
    stepper?.item?.source === "permission" &&
    !!first &&
    stepper.item.conversationId === String(first.conversation_id);
  const numbered: NumberedOption[] =
    pending.length === 1
      ? [
          { onPick: () => handleApprove(first._id), disabled: blocked(first) },
          ...(alwaysAllowLabels(first).length > 0
            ? [
                {
                  onPick: () => decide(first._id, { type: "allow" }, true),
                  disabled: blocked(first),
                },
              ]
            : []),
          { onPick: () => handleDeny(first._id), disabled: blocked(first) },
        ]
      : [
          { onPick: handleApproveAll, disabled: pending.every(blocked) },
          { onPick: handleDenyAll, disabled: pending.every(blocked) },
        ];
  const settled = useNumberedOptionKeys(numbered, {
    enabled: pending.length > 0,
    triage,
    scope,
    identity: pending.map((card) => card._id).join(","),
  });

  useEventListener("keydown", (e) => {
    if (pending.every(blocked)) return;
    const approve = matchesAction(e, "permission.approve");
    const deny = !approve && matchesAction(e, "permission.deny");
    if (!approve && !deny) return;
    if (!cardKeyContextAllowed(e, scope.current)) return;
    e.preventDefault();
    if (!settled()) return;
    if (approve) handleApproveAll();
    else handleDenyAll();
  });

  return (
    <div ref={scope} className="contents" data-numbered-options>
      <PermissionStackView
        pending={pending}
        inflight={waiting}
        onApprove={handleApprove}
        onDeny={handleDeny}
        onAlwaysAllow={(id) => decide(id, { type: "allow" }, true)}
        onApproveAll={handleApproveAll}
        onDenyAll={handleDenyAll}
        numbered
      />
    </div>
  );
}

export function PermissionStackView<PId extends string>({
  pending,
  inflight,
  onApprove,
  onDeny,
  onAlwaysAllow,
  onApproveAll,
  onDenyAll,
  numbered = false,
}: {
  /** Pending rows only; the container filters. */
  pending: PermissionViewItem<PId>[];
  inflight: ReadonlySet<string>;
  onApprove: (id: PId) => void;
  /** message: the reason typed under the row, sent to the agent. */
  onDeny: (id: PId, message?: string, remember?: boolean) => void;
  /** Approve and keep the row's suggested rules. Shown only for rows that have some. */
  onAlwaysAllow?: (id: PId) => void;
  onApproveAll: () => void;
  onDenyAll: () => void;
  numbered?: boolean;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [denying, setDenying] = useState(false);
  const alwaysAllow = onAlwaysAllow as ((id: string) => void) | undefined;
  const modern = useIsModernStyle();

  if (pending.length === 0) return null;
  const blocked = (row: PermissionViewItem) =>
    inflight.has(row._id) || row.answerer?.can_answer === false;
  const allBlocked = pending.every(blocked);
  const keyed = numbered && !allBlocked;
  // Modern: the loud ask card with 32px answers (CONV-20); the keys and the writes stay PermissionStack's.
  if (modern)
    return (
      <ModernPermissionStack
        pending={pending}
        inflight={inflight}
        onApprove={onApprove}
        onDeny={onDeny}
        onAlwaysAllow={onAlwaysAllow}
        onApproveAll={onApproveAll}
        onDenyAll={onDenyAll}
        numbered={keyed}
      />
    );
  const allSameTool = pending.every(
    (p) => p.tool_name === pending[0].tool_name,
  );

  if (collapsed) {
    return (
      <button
        onClick={() => setCollapsed(false)}
        className="w-full flex items-center justify-center gap-2 py-1 text-meta text-sol-yellow hover:text-sol-text transition-colors"
      >
        <span className="w-1.5 h-1.5 rounded-full bg-sol-yellow animate-pulse" />
        {pending.length} pending permission{pending.length !== 1 ? "s" : ""}
        <svg
          className="w-3 h-3"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M5 15l7-7 7 7"
          />
        </svg>
      </button>
    );
  }

  // Single permission: two-row layout — header + preview
  if (pending.length === 1) {
    const p = pending[0];
    const preview = p.arguments_preview;
    const isExpanded = expandedId === p._id;
    const isLong = preview && preview.length > 80;
    const alwaysShown = !!alwaysAllow && alwaysAllowLabels(p).length > 0;
    return (
      <div className="whitespace-nowrap rounded border border-sol-yellow/20 bg-sol-yellow/[0.03] overflow-hidden">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2.5 py-1.5">
          <span className="w-1.5 h-1.5 rounded-full bg-sol-yellow animate-pulse flex-shrink-0" />
          <ToolName name={p.tool_name} className="text-meta font-semibold" />
          <PermissionSourceTag permission={p} />
          {preview && !isLong && (
            <span className="flex-1 min-w-0 text-meta font-mono text-sol-text-dim truncate">
              {preview}
            </span>
          )}
          {(!preview || isLong) && <span className="flex-1" />}
          <div className="ml-auto flex items-center gap-1 flex-shrink-0">
            <button
              onClick={() => onApprove(p._id)}
              disabled={blocked(p)}
              className="inline-flex items-center gap-1 px-2.5 py-0.5 text-meta font-medium whitespace-nowrap rounded border border-sol-green/40 text-sol-green hover:bg-sol-green hover:text-sol-bg transition-colors disabled:opacity-40 disabled:pointer-events-none"
            >
              {keyed && <OptionKeyBadge n={1} />}
              {inflight.has(p._id) ? "..." : "Approve"}
            </button>
            <AlwaysAllowButton
              permission={p}
              onAlwaysAllow={alwaysAllow}
              className="px-2.5"
              badge={keyed ? 2 : undefined}
            />
            {!denying && (
              <button
                onClick={() => setDenying(true)}
                disabled={blocked(p)}
                className={`inline-flex items-center gap-1 ${DENY_CLASS}`}
              >
                {keyed && <OptionKeyBadge n={alwaysShown ? 3 : 2} />}
                Deny
              </button>
            )}
          </div>
          {!allBlocked && (
            <span className="text-meta text-sol-text-dim flex-shrink-0 hidden sm:flex items-center gap-1">
              <MenuKeyCaps action="permission.approve" className="contents" />/
              <MenuKeyCaps action="permission.deny" className="contents" />
            </span>
          )}
        </div>
        <PermissionContext permission={p} />
        {preview && isLong && (
          <div className="px-2.5 pb-1.5 -mt-0.5">
            <span className="text-meta font-mono text-sol-text-dim block whitespace-pre-wrap break-words">
              {preview}
            </span>
          </div>
        )}
        {denying && !blocked(p) && (
          <DenyReason
            onDeny={(message, remember) => onDeny(p._id, message, remember)}
            canRemember={!!p.rule_request}
            onCancel={() => setDenying(false)}
          />
        )}
      </div>
    );
  }

  // Multiple permissions: header + rows
  return (
    <div className="rounded-lg border border-sol-yellow/20 bg-sol-yellow/[0.03] overflow-hidden">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2.5 py-1 border-b border-sol-yellow/12">
        <span className="w-1.5 h-1.5 rounded-full bg-sol-yellow animate-pulse flex-shrink-0" />
        <span className="text-mark font-semibold uppercase tracking-wider text-sol-yellow whitespace-nowrap">
          {pending.length} Permissions
        </span>
        {allSameTool && (
          <ToolName
            name={pending[0].tool_name}
            className="text-meta text-sol-text-dim"
          />
        )}
        <span className="flex-1" />
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
          <button
            onClick={onApproveAll}
            disabled={allBlocked}
            className="inline-flex items-center gap-1 px-2 py-0.5 text-meta font-medium whitespace-nowrap rounded border border-sol-green/40 text-sol-green hover:bg-sol-green hover:text-sol-bg transition-colors"
          >
            {keyed && <OptionKeyBadge n={1} />}
            Approve all
          </button>
          <button
            onClick={onDenyAll}
            disabled={allBlocked}
            className="inline-flex items-center gap-1 px-2 py-0.5 text-meta font-medium whitespace-nowrap rounded border border-sol-border/40 text-sol-text-dim hover:bg-sol-red hover:text-sol-bg transition-colors"
          >
            {keyed && <OptionKeyBadge n={2} />}
            Deny all
          </button>
        </div>
        <button
          onClick={() => setCollapsed(true)}
          className="p-0.5 text-sol-text-dim hover:text-sol-text transition-colors"
          title="Collapse"
        >
          <svg
            className="w-3 h-3"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M19 9l-7 7-7-7"
            />
          </svg>
        </button>
      </div>

      <div className="divide-y divide-sol-border/10">
        {pending.map((p) => (
          <PermissionRow
            key={p._id}
            permission={p}
            onApprove={() => onApprove(p._id)}
            onDeny={(message, remember) => onDeny(p._id, message, remember)}
            onAlwaysAllow={alwaysAllow}
            isExpanded={expandedId === p._id}
            onToggleExpand={() =>
              setExpandedId(expandedId === p._id ? null : p._id)
            }
            showToolName={!allSameTool}
            inflight={inflight.has(p._id)}
          />
        ))}
      </div>

      {!allBlocked && (
        <div className="flex items-center justify-center gap-3 py-0.5 border-t border-sol-yellow/8">
          <span className="text-meta text-sol-text-dim flex items-center gap-1">
            <MenuKeyCaps action="permission.approve" className="contents" />
            approve all
          </span>
          <span className="text-meta text-sol-text-dim flex items-center gap-1">
            <MenuKeyCaps action="permission.deny" className="contents" />
            deny all
          </span>
        </div>
      )}
    </div>
  );
}

export function PermissionCard({ permission }: { permission: Permission }) {
  return <PermissionStack permissions={[permission]} />;
}
