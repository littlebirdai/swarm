import type { ReactNode } from "react";
import { isLimitNoticeSuperseded } from "../conversationProcessor";
import { cleanKeepsSystemRow } from "../cleanThread";
import {
  externalEventRowToExternalEvent,
  type ExternalEventRecord,
} from "../externalEvents";
import { CommitCard } from "../../components/CommitCard";
import { PRCard } from "../../components/PRCard";
import { ExternalEventRow } from "../../components/feed/ExternalEventRow";
import { SystemBlock } from "../../components/conversation/blocks/systemBlocks";
import { renderAssistantRow } from "./timeline-assistant-row";
import { renderUserRow } from "./timeline-user-row";
import {
  isRecoveryContinue,
  nextMessage,
  previousNonToolResultMessage,
  type TimelineRowContext,
} from "../../components/conversation/timeline-row-context";
import type {
  Message,
  TimelineItem,
} from "../../components/conversation/types";

export function renderTimelineRow(
  ctx: TimelineRowContext,
  item: TimelineItem,
  index: number,
): ReactNode {
  if (!item || index < 0 || index >= ctx.timeline.length) return null;
  if (item.type === "commit") {
    const commit = item.data;
    return (
      <CommitCard
        key={commit._id}
        sha={commit.sha}
        message={commit.message}
        timestamp={commit.timestamp}
        filesChanged={commit.files_changed}
        insertions={commit.insertions}
        deletions={commit.deletions}
        authorName={commit.author_name}
        authorEmail={commit.author_email}
        repository={commit.repository}
        files={commit.files}
      />
    );
  }

  if (item.type === "pull_request") {
    const pr = item.data;
    return (
      <PRCard
        key={pr._id}
        _id={pr._id}
        number={pr.number}
        title={pr.title}
        body={pr.body}
        state={pr.state}
        repository={pr.repository}
        author_github_username={pr.author_github_username}
        head_ref={pr.head_ref}
        base_ref={pr.base_ref}
        additions={pr.additions}
        deletions={pr.deletions}
        changed_files={pr.changed_files}
        commits_count={pr.commits_count}
        files={pr.files}
        created_at={pr.created_at}
        updated_at={pr.updated_at}
        merged_at={pr.merged_at}
      />
    );
  }

  if (item.type === "external_event") {
    const row = item.data as ExternalEventRecord;
    return (
      <div
        key={row._id}
        className="mx-auto conv-col px-2 sm:px-4 py-0.5"
        title="This session's own git activity, and events on the pull request it shepherds"
      >
        <ExternalEventRow
          event={externalEventRowToExternalEvent(row)}
          density="transcript"
          omitRefs={["session_id"]}
        />
      </div>
    );
  }

  const msg = item.data as Message;
  if (msg.role === "system") {
    if (ctx.foldWorkingTurns && !cleanKeepsSystemRow(msg.content, msg.subtype))
      return null;
    if (
      isLimitNoticeSuperseded(
        msg.content,
        msg.subtype,
        previousNonToolResultMessage(ctx, index),
        isRecoveryContinue(nextMessage(ctx, index)),
      )
    )
      return null;
    return (
      <SystemBlock
        key={msg._id}
        content={msg.content || ""}
        subtype={msg.subtype}
        timestamp={msg.timestamp}
        messageUuid={msg.message_uuid}
        messageId={msg._id}
        conversationId={ctx.conversation?._id}
        onStartShareSelection={ctx.onStartShareSelection}
      />
    );
  }

  if (msg.role === "user") return renderUserRow(ctx, msg, index);
  if (msg.role === "assistant") return renderAssistantRow(ctx, msg, index);
  return null;
}

export function timelineItemId(item: TimelineItem): string {
  if (item.type === "message") return (item.data as Message)._id;
  if (item.type === "commit")
    return `commit-${(item.data as any).sha || (item.data as any)._id}`;
  if (item.type === "external_event") return `event-${(item.data as any)._id}`;
  return `pr-${(item.data as any)._id}`;
}

export function firstRenderedRowAtOrAfter(
  ctx: TimelineRowContext,
  start: number,
): number {
  if (start < 0) return -1;
  for (let i = start; i < ctx.timeline.length; i++) {
    if (renderTimelineRow(ctx, ctx.timeline[i], i)) return i;
  }
  return -1;
}
