import { useCallback } from "react";
import type { ConvexReactClient } from "convex/react";
import { captureException } from "@sentry/react";
import { toast } from "sonner";
import { api as typedApi } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { formatMessagePartsForCopy } from "../../lib/conversationFormat";
import { shareTokenArg } from "../../lib/shareTokenScope";
import { copyToClipboard } from "../../lib/utils";

const api = typedApi as any;

export interface ConversationSessionActionsInput {
  convex: ConvexReactClient;
  convexConvId: Id<"conversations"> | undefined;
  conversationId: string | undefined;
  profilePinned: boolean;
  shortId: string | undefined;
  sessionId: string | undefined;
  agentType: string | undefined;
  projectDir: string | null | undefined;
  managedSessionId: string | undefined;
  isOwner: boolean;
  pinToProfile: (args: { conversation_id: any }) => Promise<unknown>;
  unpinFromProfile: (args: { conversation_id: any }) => Promise<unknown>;
}

export function useConversationSessionActions({
  convex,
  convexConvId,
  conversationId,
  profilePinned,
  shortId,
  sessionId,
  agentType,
  projectDir,
  managedSessionId,
  isOwner,
  pinToProfile,
  unpinFromProfile,
}: ConversationSessionActionsInput) {
  const handleCopyAll = useCallback(() => {
    if (!convexConvId) {
      toast.error("No messages to copy");
      return;
    }

    const loadFormatted = async (): Promise<string> => {
      const allMessages: any[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 500; i++) {
        const result: any = await convex.query(
          api.conversationMessages.copyAllMessages,
          {
            conversation_id: convexConvId,
            paginationOpts: { numItems: 200, cursor },
            ...shareTokenArg(convexConvId),
          },
        );
        if (!result) break;
        if (result.page?.length) allMessages.push(...result.page);
        if (result.isDone) break;
        cursor = result.continueCursor;
      }
      return allMessages
        .filter(
          (msg: any) =>
            msg.role !== "system" && msg.subtype !== "compact_boundary",
        )
        .map((msg: any) => {
          const ts = new Date(msg.timestamp).toLocaleString();
          const label = msg.role === "user" ? "User" : "Assistant";
          const text = formatMessagePartsForCopy(
            msg.content,
            msg.tool_calls,
            msg.tool_results,
          );
          if (!text) return null;
          return `[${ts}] ${label}:\n${text}\n`;
        })
        .filter(Boolean)
        .join("\n");
    };

    toast.info("Loading all messages...");

    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      const item = new ClipboardItem({
        "text/plain": loadFormatted().then((text) => {
          if (!text) throw new Error("empty");
          return new Blob([text], { type: "text/plain" });
        }),
      });
      navigator.clipboard
        .write([item])
        .then(() => toast.success("Conversation copied to clipboard"))
        .catch((err: unknown) => {
          if (err instanceof Error && err.message === "empty") {
            toast.error("No messages to copy");
          } else {
            toast.error("Failed to copy to clipboard");
          }
        });
      return;
    }

    loadFormatted()
      .then((text) => {
        if (!text) {
          toast.error("No messages to copy");
          return;
        }
        return copyToClipboard(text).then(() =>
          toast.success("Conversation copied to clipboard"),
        );
      })
      .catch(() => toast.error("Failed to copy to clipboard"));
  }, [convex, convexConvId]);

  const buildResumeCommand = useCallback(
    (targetAgent: "claude" | "codex"): string | null => {
      if (!conversationId) return null;
      const cdPrefix = projectDir ? `cd ${projectDir} && ` : "";
      const sourceAgent = agentType === "codex" ? "codex" : "claude";
      if (targetAgent === sourceAgent && targetAgent === "codex") {
        const codexId = managedSessionId || sessionId;
        if (!codexId) return null;
        return `${cdPrefix}codex resume ${codexId}`;
      }
      const resumeId = shortId || managedSessionId || sessionId;
      if (!resumeId) return null;
      return `${cdPrefix}cast resume ${resumeId}${targetAgent !== sourceAgent ? ` --as ${targetAgent}` : ""}`;
    },
    [
      conversationId,
      shortId,
      managedSessionId,
      sessionId,
      agentType,
      projectDir,
    ],
  );

  const handleCopyResumeCommand = useCallback(
    async (targetAgent: "claude" | "codex") => {
      try {
        const cmd = buildResumeCommand(targetAgent);
        if (!cmd) {
          toast.error("No session to resume");
          return;
        }
        await copyToClipboard(cmd);
        toast.success(`Resume command copied (${targetAgent})`);
      } catch {
        toast.error("Failed to copy");
      }
    },
    [buildResumeCommand],
  );

  const togglePublicProfilePin = useCallback(() => {
    const convId = conversationId;
    if (!convId || !isOwner) return;
    const pinned = profilePinned;
    void (
      pinned
        ? unpinFromProfile({ conversation_id: convId as any })
        : pinToProfile({ conversation_id: convId as any })
    )
      .then(() =>
        toast.success(
          pinned
            ? "Removed from your public profile"
            : "Pinned — this session is now public on your profile",
        ),
      )
      .catch((error) => {
        captureException(error);
        toast.error(
          error instanceof Error
            ? error.message
            : "Failed to update profile pin",
        );
      });
  }, [conversationId, profilePinned, isOwner, pinToProfile, unpinFromProfile]);

  return { handleCopyAll, handleCopyResumeCommand, togglePublicProfilePin };
}
