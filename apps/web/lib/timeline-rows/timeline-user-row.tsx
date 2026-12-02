import { Fragment, type ReactNode } from "react";
import { isHostedAgentType } from "@codecast/agent-clients/agentClients";
import {
  isMidWorkReviveNotice,
  isMoveInterruptNotice,
} from "@codecast/messages/machineMessages";
import { isForkSeedClientId } from "@codecast/sessions/forkSeed";
import { goalFrameLine, goalMessageBody } from "@codecast/messages/sessionGoal";
import { SessionHandoffCard } from "../../components/conversation/SessionHandoff";
import {
  ApprovalAnswerLine,
  approvalAnswerAddsToReceipt,
} from "../../components/conversation/HostedNotice";
import { PermissionAnswer } from "../../components/conversation/PermissionAsk";
import { PlanBlock } from "../../components/conversation/blocks/planBlock";
import { VaultReadyLine } from "../../components/conversation/blocks/VaultRequestCard";
import {
  AgentSwitchDivider,
  BashCommandBlock,
  ChatWakeBlock,
  CommandMessageBlock,
  CompactionSummaryBlock,
  ContextRecoveryDivider,
  EscalationDivider,
  FoldedPromptBlock,
  HuddleSummaryBlock,
  InterruptStatusLine,
  MachineMoveDivider,
  NudgeLine,
  ReviveDivider,
  ScheduledTaskBlock,
  SessionMessageBlock,
  SkillExpansionBlock,
  TaskNotificationLine,
  TeammateEventsBlock,
  WorkflowTaskBlock,
} from "../../components/conversation/blocks/systemBlocks";
import {
  AgentWorkingBubble,
  ForkSeedMark,
  UserPrompt,
} from "../../components/conversation/blocks/turnBlocks";
import {
  FOLD_KEPT_USER_KINDS,
  stripSystemTags,
} from "../../components/conversation/classify";
import { nudgeLabel } from "../../components/sessionMessage";
import type { LiveAgentStatus } from "../pendingBanner";
import {
  forkHandlerFor,
  isRecoveryContinue,
  turnEndedSilent,
  type TimelineRowContext,
} from "../../components/conversation/timeline-row-context";
import type { Message } from "../../components/conversation/types";

function renderNormalUserRow(
  ctx: TimelineRowContext,
  msg: Message,
  kind: Extract<
    NonNullable<ReturnType<TimelineRowContext["userMsgKindMap"]["get"]>>,
    {
      kind: "direct_user" | "decision_answer" | "screen_recording" | "normal";
    }
  >,
): ReactNode {
  const { conversation } = ctx;
  if (!msg.content?.trim() && !msg.images?.some((img) => !img.tool_use_id))
    return null;
  if (ctx.nudgeRuns.folded.has(msg._id)) return null;
  const msgSender = ctx.resolveMsgSender(
    msg,
    kind.kind === "direct_user" ? kind.from : undefined,
  );
  if (kind.kind === "normal" && isMidWorkReviveNotice(msg.content)) {
    return (
      <ReviveDivider
        key={msg._id}
        content={msg.content!}
        timestamp={msg.timestamp}
      />
    );
  }
  if (kind.kind === "normal" && isMoveInterruptNotice(msg.content)) {
    return (
      <ReviveDivider
        key={msg._id}
        content={msg.content!}
        timestamp={msg.timestamp}
        cause="move"
      />
    );
  }
  if (kind.kind === "normal" && isRecoveryContinue(msg)) {
    return (
      <NudgeLine
        key={msg._id}
        messageId={msg._id}
        text={nudgeLabel(msg.content) ?? (msg.content || "")}
        count={1}
        timestamp={msg.timestamp}
        recovery
        pending={!!msg._isOptimistic || !!msg._isQueued}
      />
    );
  }
  const nudgeRun =
    kind.kind === "normal" ? ctx.nudgeRuns.runs.get(msg._id) : undefined;
  if (nudgeRun) {
    return (
      <NudgeLine
        key={msg._id}
        messageId={msg._id}
        text={nudgeRun.text}
        count={nudgeRun.count}
        timestamp={msg.timestamp}
        userName={msgSender.name}
        avatarUrl={msgSender.image}
      />
    );
  }
  const userName = msgSender.name;
  if (ctx.retryFold?.hidden.has(msg._id)) return null;
  if (
    kind.kind === "decision_answer" &&
    isHostedAgentType(conversation?.agent_type)
  ) {
    if (!approvalAnswerAddsToReceipt(kind.decision.answer)) return null;
    return <ApprovalAnswerLine key={msg._id} answer={kind.decision.answer} />;
  }
  const decision = kind.kind === "decision_answer" ? kind.decision : undefined;
  const forkSeedParent = isForkSeedClientId(msg.client_id)
    ? conversation?.forked_from
    : undefined;
  const userPrompt = (
    <UserPrompt
      key={msg._id}
      bubble={ctx.foldWorkingTurns}
      content={
        kind.kind === "direct_user"
          ? kind.body
          : kind.kind === "screen_recording"
            ? kind.recording.caption
            : decision
              ? decision.answer
              : msg.content || ""
      }
      screenRecording={
        kind.kind === "screen_recording" ? kind.recording : undefined
      }
      decision={decision}
      images={msg.images}
      timestamp={msg.timestamp}
      messageId={msg._id}
      messageUuid={msg.message_uuid}
      conversationId={conversation?._id}
      collapsed={false}
      userName={userName}
      avatarUrl={msgSender.image}
      isHighlighted={ctx.highlightedMessageId === msg._id}
      shareSelectionMode={ctx.shareSelectionMode}
      isSelectedForShare={ctx.selectedMessageIds.has(msg._id)}
      onToggleShareSelection={ctx.onToggleShareSelection}
      onStartShareSelection={ctx.onStartShareSelection}
      onForkFromMessage={forkHandlerFor(ctx, msg.message_uuid)}
      forkChildren={
        msg.message_uuid ? ctx.forkPointMap[msg.message_uuid] : undefined
      }
      onBranchSwitch={ctx.onBranchSwitch}
      activeBranchId={ctx.activeBranchId}
      loadingBranchId={ctx.loadingBranchId}
      isPending={!!msg._isOptimistic}
      saveFailed={msg.saveFailed}
      isQueued={!!msg._isQueued}
      agentStatus={
        ctx.isSessionDisconnected || conversation?.status !== "active"
          ? undefined
          : (ctx.agentStatus as LiveAgentStatus | undefined)
      }
      mainDivergentPreview={
        msg.message_uuid
          ? conversation?.main_divergent_previews_by_fork?.[msg.message_uuid]
          : undefined
      }
    />
  );
  const prompt = decision ? (
    <PermissionAnswer key={msg._id} decision={decision}>
      {userPrompt}
    </PermissionAnswer>
  ) : (
    userPrompt
  );
  if (ctx.awaitingReplyTo === msg._id && ctx.isSessionConnected)
    return (
      <Fragment key={msg._id}>
        {prompt}
        <AgentWorkingBubble />
      </Fragment>
    );
  if (!forkSeedParent) return prompt;
  return (
    <Fragment key={msg._id}>
      <ForkSeedMark
        parentId={forkSeedParent}
        parentTitle={conversation?.forked_from_details?.title}
        parentUsername={conversation?.forked_from_details?.username}
        convLink={ctx.convLink}
      />
      {prompt}
    </Fragment>
  );
}

export function renderUserRow(
  ctx: TimelineRowContext,
  msg: Message,
  index: number,
): ReactNode {
  const { conversation, commandExpansionMap } = ctx;
  const kind = ctx.userMsgKindMap.get(msg._id) ?? { kind: "normal" as const };
  if (ctx.foldWorkingTurns && !FOLD_KEPT_USER_KINDS.has(kind.kind)) return null;
  switch (kind.kind) {
    case "session_handoff":
      return (
        <SessionHandoffCard
          key={msg._id}
          handoff={kind.handoff}
          source={ctx.handedOffFrom}
          timestamp={msg.timestamp}
          convLink={ctx.convLink}
          navigateToSession={ctx.navigateToSession}
        />
      );
    case "context_recovery":
      return (
        <ContextRecoveryDivider
          key={msg._id}
          recovery={kind.recovery}
          timestamp={msg.timestamp}
        />
      );
    case "tool_results_only":
    case "compaction_prompt":
    case "noise":
    case "empty":
    case "poll_response":
      return null;
    case "command": {
      const cmdSender = ctx.resolveMsgSender(msg);
      return (
        <CommandMessageBlock
          key={msg._id}
          messageId={msg._id}
          content={msg.content!}
          expansion={commandExpansionMap.byCommand.get(msg._id)}
          timestamp={msg.timestamp}
          userName={cmdSender.name}
          avatarUrl={cmdSender.image}
          agentType={conversation?.agent_type}
        />
      );
    }
    case "bash_input": {
      const bashSender = ctx.resolveMsgSender(msg);
      const paired = commandExpansionMap.bashByInput.get(msg._id);
      return (
        <BashCommandBlock
          key={msg._id}
          messageId={msg._id}
          command={kind.command}
          stdout={paired?.stdout}
          stderr={paired?.stderr}
          timestamp={msg.timestamp}
          userName={bashSender.name}
          avatarUrl={bashSender.image}
        />
      );
    }
    case "bash_output": {
      if (commandExpansionMap.consumed.has(msg._id)) return null;
      const bashSender = ctx.resolveMsgSender(msg);
      return (
        <BashCommandBlock
          key={msg._id}
          messageId={msg._id}
          stdout={kind.stdout}
          stderr={kind.stderr}
          timestamp={msg.timestamp}
          userName={bashSender.name}
          avatarUrl={bashSender.image}
        />
      );
    }
    case "interrupt":
      if (isHostedAgentType(conversation?.agent_type))
        return kind.tone === "amber" ? (
          <InterruptStatusLine key={msg._id} label="You stopped this" />
        ) : null;
      return (
        <InterruptStatusLine
          key={msg._id}
          label={kind.tone === "amber" ? "turn aborted" : undefined}
          tone={kind.tone}
        />
      );
    case "machine_move":
      if (commandExpansionMap.consumed.has(msg._id)) return null;
      return (
        <MachineMoveDivider
          key={msg._id}
          content={msg.content || ""}
          destination={kind.destination}
          fromLabel={kind.fromLabel}
          machineChanged={kind.machineChanged}
          extra={commandExpansionMap.machineMoveExtra.get(msg._id)}
          timestamp={msg.timestamp}
        />
      );
    case "agent_switch":
      if (commandExpansionMap.consumed.has(msg._id)) return null;
      return (
        <AgentSwitchDivider
          key={msg._id}
          toLabel={kind.toLabel}
          fromLabel={kind.fromLabel}
          content={msg.content || ""}
          timestamp={msg.timestamp}
        />
      );
    case "session_escalation":
      return (
        <EscalationDivider
          key={msg._id}
          escalation={kind.escalation}
          conversationShortId={
            conversation?.short_id ??
            (conversation?._id
              ? String(conversation._id).slice(0, 7)
              : undefined)
          }
          timestamp={msg.timestamp}
        />
      );
    case "background_agent_stopped":
      return (
        <InterruptStatusLine
          key={msg._id}
          label={
            kind.agentName
              ? `background agent "${kind.agentName}" stopped`
              : "background agent stopped"
          }
          tone="amber"
        />
      );
    case "continuation":
      return (
        <InterruptStatusLine
          key={msg._id}
          label="session continued"
          tone="sky"
        />
      );
    case "skill_expansion":
      if (commandExpansionMap.consumed.has(msg._id)) return null;
      return (
        <SkillExpansionBlock
          key={msg._id}
          content={msg.content!}
          timestamp={msg.timestamp}
          cmdName={kind.cmdName}
          collapsed={ctx.condensedFeed}
        />
      );
    case "task_notification":
      return (
        <TaskNotificationLine
          key={msg._id}
          content={msg.content!}
          timestamp={msg.timestamp}
          agentNameToChildMap={ctx.agentNameToChildMap}
        />
      );
    case "scheduled_task":
      return (
        <ScheduledTaskBlock
          key={msg._id}
          content={msg.content!}
          timestamp={msg.timestamp}
          hosted={isHostedAgentType(conversation?.agent_type)}
          unanswered={turnEndedSilent(ctx, index)}
        />
      );
    case "goal_round": {
      const line = goalFrameLine(kind.frame);
      return (
        <FoldedPromptBlock
          key={msg._id}
          label={line.label}
          preview={line.detail}
          content={goalMessageBody(msg.content!)}
          timestamp={msg.timestamp}
        />
      );
    }
    case "role_brief":
      return (
        <FoldedPromptBlock
          key={msg._id}
          label="Role brief"
          preview={stripSystemTags(msg.content!)
            .trim()
            .split("\n")[0]
            .replace(/\*\*/g, "")}
          content={stripSystemTags(msg.content!).trim()}
          timestamp={msg.timestamp}
        />
      );
    case "workflow_frame":
      if (kind.frame === "user request")
        return (
          <FoldedPromptBlock
            key={msg._id}
            label="Request"
            preview={kind.body.split("\n")[0]}
            content={kind.body}
            timestamp={msg.timestamp}
          />
        );
      return (
        <WorkflowTaskBlock
          key={msg._id}
          body={kind.body}
          timestamp={msg.timestamp}
        />
      );
    case "session_message":
      if (isHostedAgentType(conversation?.agent_type)) {
        return (
          <UserPrompt
            key={msg._id}
            content={kind.body}
            timestamp={msg.timestamp}
            messageId={msg._id}
            messageUuid={msg.message_uuid}
            conversationId={conversation?._id}
            collapsed={false}
            userName={
              conversation?.user?.name ||
              conversation?.user?.email?.split("@")[0]
            }
            isHighlighted={ctx.highlightedMessageId === msg._id}
          />
        );
      }
      return (
        <SessionMessageBlock
          key={msg._id}
          variant={kind.variant === "agent" ? "agent" : "session"}
          from={kind.from}
          name={kind.name}
          body={kind.body}
          timestamp={msg.timestamp}
          linkToConversationId={
            kind.variant === "agent"
              ? ctx.agentNameToChildMap?.[kind.from]
              : undefined
          }
          intent={kind.intent}
        />
      );
    case "huddle_summary":
      return (
        <HuddleSummaryBlock
          key={msg._id}
          huddle={kind.huddle}
          timestamp={msg.timestamp}
        />
      );
    case "chat_wake":
      return (
        <ChatWakeBlock
          key={msg._id}
          wake={kind.wake}
          timestamp={msg.timestamp}
        />
      );
    case "vault_ready":
      return (
        <VaultReadyLine
          key={msg._id}
          vault={kind.vault}
          timestamp={msg.timestamp}
        />
      );
    case "task_prompt":
      return null;
    case "compaction_summary":
      return <CompactionSummaryBlock key={msg._id} content={msg.content!} />;
    case "plan":
      return (
        <PlanBlock
          key={msg._id}
          content={kind.planContent}
          timestamp={msg.timestamp}
          collapsed={false}
          messageId={msg._id}
          conversationId={conversation?._id}
          onStartShareSelection={ctx.onStartShareSelection}
        />
      );
    case "teammate_events":
      return (
        <TeammateEventsBlock
          key={msg._id}
          content={msg.content || ""}
          timestamp={msg.timestamp}
          spawnedByConversationId={
            (conversation as any)?.spawned_by_conversation_id
          }
          agentNameToChildMap={ctx.agentNameToChildMap}
        />
      );
    case "direct_user":
    case "decision_answer":
    case "screen_recording":
    case "normal":
      return renderNormalUserRow(ctx, msg, kind);
  }
  return null;
}
