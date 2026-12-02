import { Fragment, type ReactNode } from "react";
import { isHostedAgentType } from "@codecast/agent-clients/agentClients";
import {
  HostedNotice,
  MailConnectChip,
  RoutineOfferChip,
  hostedNoticeKind,
  offersMailConnect,
  routineOffer,
} from "../../components/conversation/HostedNotice";
import {
  CompactionSummaryBlock,
  WorkflowEventBlock,
} from "../../components/conversation/blocks/systemBlocks";
import { CompactTurnCard } from "../../components/conversation/blocks/compactTurnCard";
import {
  AssistantBlock,
  CompactCollapsedTurn,
} from "../../components/conversation/blocks/turnBlocks";
import {
  extractCompactionSummaryContent,
  isHiddenStubMessage,
  parseWorkflowEventContent,
} from "../../components/conversation/classify";
import { EMPTY_RECEIPT_ENTRIES } from "../conversationTurnDefaults";
import { FeatureUpsell } from "../../components/agentFeatures/FeatureUpsell";
import {
  assistantRowDerived,
  collapseTurnHandlerFor,
  condensedReceiptFor,
  forkHandlerFor,
  lastPersonWords,
  nextMessage,
  previousNonToolResultMessage,
  relevantToolResultsFor,
  type TimelineRowContext,
} from "../../components/conversation/timeline-row-context";
import type {
  Message,
  MessageFeedDensity,
} from "../../components/conversation/types";

export function renderAssistantRow(
  ctx: TimelineRowContext,
  msg: Message,
  index: number,
): ReactNode {
  const { conversation, turnAggregates, expandedGroups, feedDensity } = ctx;
  const wfEvent = parseWorkflowEventContent(msg.content);
  if (msg.subtype === "workflow_event" || wfEvent) {
    if (
      wfEvent?.__wf === "workflow_run" &&
      wfEvent.run_id &&
      ctx.wfRunCardOwner.get(wfEvent.run_id) !== msg._id
    )
      return null;
    return (
      <WorkflowEventBlock
        key={msg._id}
        content={msg.content || ""}
        workflowRun={ctx.workflowRun as any}
        onGateChoice={ctx.onGateChoice}
      />
    );
  }

  const notice = hostedNoticeKind(msg);
  if (notice) {
    if (ctx.retryFold?.hidden.has(msg._id)) return null;
    const asked = lastPersonWords(ctx, index);
    return (
      <HostedNotice
        key={msg._id}
        kind={notice}
        content={msg.content || ""}
        conversationId={conversation?._id}
        retryText={asked}
        live={!nextMessage(ctx, index)}
        retries={(ctx.retryFold?.attempts.get(msg._id) ?? 1) - 1}
      />
    );
  }

  const clean = ctx.cleanRows?.get(msg._id);
  if (ctx.cleanRows && !clean) return null;

  const prevMsgForCompaction = previousNonToolResultMessage(ctx, index);
  if (
    prevMsgForCompaction?.role === "user" &&
    ctx.userMsgKindMap.get(prevMsgForCompaction._id)?.kind ===
      "compaction_prompt"
  ) {
    const summaryContent = extractCompactionSummaryContent(msg.content || "");
    if (!summaryContent) return null;
    return <CompactionSummaryBlock key={msg._id} content={summaryContent} />;
  }

  if (isHiddenStubMessage(msg)) return null;

  const { isFirstInSequence, runMessageIds } = assistantRowDerived(
    ctx,
    msg,
    index,
  );

  const turnKey = turnAggregates.turnKeyOf.get(msg._id);
  const turnExpanded = turnKey ? expandedGroups.has(turnKey) : false;
  if (ctx.foldTurns && turnKey && !turnExpanded) {
    const lastText = turnAggregates.lastTextOf.get(turnKey);
    if (lastText) {
      if (msg._id !== lastText) return null;
      return (
        <CompactCollapsedTurn
          key={msg._id}
          content={msg.content || ""}
          onExpand={() => ctx.toggleGroup(turnKey)}
        />
      );
    }
    if (turnAggregates.firstAssistOf.get(turnKey) !== msg._id) return null;
    const stats = turnAggregates.statsOf.get(turnKey);
    return (
      <CompactTurnCard
        key={msg._id}
        preview={stats?.preview || ""}
        messageCount={stats?.messages || 0}
        toolCount={stats?.tools || 0}
        workedMs={stats ? stats.endedAt - stats.startedAt : 0}
        onExpand={() => ctx.toggleGroup(turnKey)}
      />
    );
  }
  if (feedDensity === "condensed" && turnAggregates.absorbed.has(msg._id))
    return null;
  const effectiveDensity: MessageFeedDensity =
    feedDensity === "compact" ? "full" : feedDensity;
  const isTurnFirst = turnKey
    ? turnAggregates.firstAssistOf.get(turnKey) === msg._id
    : false;
  const receiptEntries =
    feedDensity === "condensed"
      ? (turnAggregates.receiptOf.get(msg._id) ?? EMPTY_RECEIPT_ENTRIES)
      : EMPTY_RECEIPT_ENTRIES;
  const condensedReceipt = condensedReceiptFor(
    ctx,
    msg,
    receiptEntries,
    expandedGroups.has(msg._id),
  );
  const onCollapseTurn =
    ctx.foldTurns && turnKey && isTurnFirst
      ? collapseTurnHandlerFor(ctx, msg, turnKey)
      : undefined;

  const relevantToolResults = relevantToolResultsFor(ctx, msg);

  const assistantBlock = (
    <AssistantBlock
      key={msg._id}
      content={clean ? clean.text : msg.content}
      timestamp={msg.timestamp}
      thinking={clean ? undefined : msg.thinking}
      showThinking={ctx.showThinking}
      toolCalls={clean ? clean.tools : msg.tool_calls}
      toolResults={relevantToolResults}
      images={clean ? undefined : msg.images}
      messageId={msg._id}
      messageUuid={msg.message_uuid}
      conversationId={conversation?._id}
      density={clean ? "full" : effectiveDensity}
      condensedReceipt={clean ? undefined : condensedReceipt}
      globalToolResultMap={
        condensedReceipt ? ctx.globalToolResultMap : undefined
      }
      onCollapseTurn={onCollapseTurn}
      childConversationMap={conversation?.child_conversation_map}
      childConversations={conversation?.child_conversations}
      agentNameToChildMap={ctx.agentNameToChildMap}
      showHeader={clean ? clean.header : isFirstInSequence}
      bubble={!!clean}
      toolCallChangeSelectionMap={ctx.toolCallChangeSelectionMap}
      isHighlighted={ctx.highlightedMessageId === msg._id}
      runMessageIds={runMessageIds}
      shareSelectionMode={ctx.shareSelectionMode}
      isSelectedForShare={ctx.selectedMessageIds.has(msg._id)}
      onToggleShareSelection={ctx.onToggleShareSelection}
      onStartShareSelection={ctx.onStartShareSelection}
      agentType={ctx.messageAuthors.get(msg._id)}
      taskSubjectMap={ctx.taskSubjectMap}
      taskRecordMap={ctx.taskRecordMap}
      onForkFromMessage={forkHandlerFor(ctx, msg.message_uuid)}
      forkChildren={
        msg.message_uuid ? ctx.forkPointMap[msg.message_uuid] : undefined
      }
      onBranchSwitch={ctx.onBranchSwitch}
      activeBranchId={ctx.activeBranchId}
      loadingBranchId={ctx.loadingBranchId}
      mainDivergentPreview={
        msg.message_uuid
          ? conversation?.main_divergent_previews_by_fork?.[msg.message_uuid]
          : undefined
      }
      model={msg.model}
      onSendInlineMessage={
        ctx.canAnswerSession ? ctx.onSendInlineMessage : undefined
      }
      isConversationActive={conversation?.status === "active"}
      globalImageMap={ctx.globalImageMap}
      globalFileMap={ctx.globalFileMap}
    />
  );
  const hostedLast =
    isHostedAgentType(conversation?.agent_type) && !nextMessage(ctx, index);
  const offer =
    hostedLast && !offersMailConnect(msg.content)
      ? routineOffer(
          msg.content,
          lastPersonWords(ctx, index),
          ctx.retryFold?.personTurns ?? 0,
          ctx.agentStatus === "working",
        )
      : null;
  const connectChip = !hostedLast ? null : offersMailConnect(msg.content) ? (
    <MailConnectChip key={`${msg._id}:connect`} />
  ) : offer ? (
    <RoutineOfferChip
      key={`${msg._id}:routine`}
      offer={offer}
      onAsk={ctx.onSendInlineMessage}
    />
  ) : null;
  const featureChip =
    ctx.featureMoment?.id === msg._id ? (
      <FeatureUpsell
        key={`${msg._id}:feature`}
        slug={ctx.featureMoment.moment.slug}
        variant="quiet"
        reason={ctx.featureMoment.moment.reason}
        className="mb-4 mt-0.5 pl-[42px] pr-4"
      />
    ) : null;
  if (connectChip || featureChip)
    return (
      <Fragment key={msg._id}>
        {assistantBlock}
        {connectChip}
        {featureChip}
      </Fragment>
    );
  return assistantBlock;
}
