import * as fs from "fs";
import { type TitleCache, saveTitleCache } from "./titleCache.js";
import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import type { ResumeOptions } from "./daemon-commands/dependencies.js";
import { backendSwitchHeld } from "./claudeSdk/switchBackend.js";
import { log } from "./daemon-log.js";
import {
  workflowAgentTranscriptPathFor,
  findSessionFile,
} from "./session-file-index.js";
import {
  clientOwnsSessionStore,
  shouldMaterializeFreshClaudeSession,
} from "./resume-transcript-rules.js";
import { autoResumeSession } from "./auto-resume.js";
import { resolveSiteUrl } from "./config/types.js";
import {
  fetchExport,
  hasResumableMessages,
  generateCodexJsonl,
  chooseClaudeTailMessagesForTokenBudget,
  generateClaudeCodeJsonl,
  writeClaudeCodeSession,
  writeCodexSession,
} from "./jsonlGenerator.js";
import {
  unresumableConversations,
  resumeSessionCache,
  resumeFatalReasons,
} from "./resume-state.js";
import { CLAUDE_AUTO_TRIM_TARGET_TOKENS } from "./resumeCommand.js";
import { setPosition } from "./positionTracker.js";
import { isDeliveryVerdict } from "./pane-input-guard.js";
import { resumeHost } from "./resume-host.js";

export const repairAttempts = new Map<string, number>();

const REPAIR_COOLDOWN_MS = 60 * 1000;

const repairInFlight = new Map<string, Promise<boolean>>();

export async function repairAndResumeSession(
  sessionId: string,
  titleCache: TitleCache,
  cwdOverride?: string,
  conversationId?: string,
  agentTypeHint?: AgentClientId,
  opts?: ResumeOptions,
): Promise<boolean> {
  const claudeSdkBackend = resumeHost().claudeSdkBackend();
  // An SDK session is resumed by its backend only; a repaired tmux copy would run beside it.
  if (
    claudeSdkBackend &&
    (claudeSdkBackend.conversationForSession(sessionId) ||
      (conversationId && claudeSdkBackend.owns(conversationId)))
  )
    return false;
  // A backend switch brings the session back itself; a repair now would rebuild it under the switch.
  if (backendSwitchHeld(sessionId, conversationId)) return false;
  const existing = repairInFlight.get(sessionId);
  if (existing) return existing;

  const cooldownKey = conversationId || sessionId;
  const lastAttempt =
    repairAttempts.get(cooldownKey) || repairAttempts.get(sessionId);
  if (lastAttempt && Date.now() - lastAttempt < REPAIR_COOLDOWN_MS) {
    log(
      `Repair cooldown active for ${sessionId.slice(0, 8)} (conv=${conversationId?.slice(0, 8) ?? "?"}), skipping`,
    );
    return false;
  }

  // A Workflow-tool agent has no standalone session to repair into: regenerating
  // its transcript from Convex overwrites the host run's agent file (the
  // `.bak` + truncated `agent-*.jsonl` pairs of 2026-08-20) and the resume is
  // refused downstream anyway. Stop before touching the disk.
  const workflowAgentTranscript =
    await workflowAgentTranscriptPathFor(sessionId);
  if (workflowAgentTranscript) {
    log(
      `Cannot repair ${sessionId.slice(0, 8)}: workflow agent transcript (${workflowAgentTranscript}) — the host session owns it`,
    );
    return false;
  }

  // A store-owned client (cursor/opencode/pi) has no local Claude/Codex JSONL to
  // repair — regenerating one and writing it over the client's own store corrupts
  // it (opencode's shared SQLite db, ct-39174/ct-39178). The prior guard checked
  // only agentTypeHint, so a caller that passed no hint (e.g. the retry/heal paths)
  // sent an opencode session straight into Claude regeneration and clobbered the db.
  // Resolve the type from the hint OR the on-disk session file (findSessionFile has
  // no cursor lookup, hence the hint) and re-resume instead of touching a transcript.
  const repairType =
    agentTypeHint ?? findSessionFile(sessionId)?.agentType ?? "claude";
  if (clientOwnsSessionStore(repairType)) {
    log(
      `Repairing ${repairType} session ${sessionId.slice(0, 8)} = re-resume (${repairType} owns its session store; no Claude/Codex JSONL to regenerate)`,
    );
    return autoResumeSession(
      sessionId,
      titleCache,
      cwdOverride,
      conversationId,
      repairType,
      opts,
    );
  }

  const promise = (async (): Promise<boolean> => {
    let success = false;

    try {
      const config = resumeHost().readConfig();
      if (!config?.convex_url || !config?.auth_token) {
        log(`Cannot repair session: missing config`);
        return false;
      }

      const convId =
        conversationId ||
        (() => {
          const cache = resumeHost().readConversationCache();
          return cache[sessionId];
        })();

      if (!convId) {
        log(`Cannot repair ${sessionId.slice(0, 8)}: no conversation_id found`);
        return false;
      }

      const siteUrl = resolveSiteUrl(config);

      try {
        log(
          `Repairing session ${sessionId.slice(0, 8)} via Convex regeneration...`,
        );
        const exportData = await fetchExport(
          siteUrl,
          config.auth_token!,
          convId,
        );
        if (!hasResumableMessages(exportData)) {
          log(
            `Repair aborted for ${sessionId.slice(0, 8)}: conversation has no resumable messages`,
          );
          unresumableConversations.add(convId);
          // Permanent: stop the health check from repairing it again every pass.
          resumeSessionCache.delete(sessionId);
          return false;
        }
        const sessionFile = findSessionFile(sessionId);
        const agentType = agentTypeHint || sessionFile?.agentType || "claude";
        const isCodexSession = agentType === "codex";
        const failureReason = !isCodexSession
          ? (resumeFatalReasons.get(sessionId) ?? null)
          : null;
        const projectPath = await resumeHost().regenerationCwd(
          exportData,
          cwdOverride,
        );
        if (!projectPath) {
          // Writing the rollout anyway would stamp it with the daemon's own cwd
          // (`/`) and overwrite whatever transcript is on disk with one that
          // resumes into Codex's working-directory picker — the 2026-09-05 loop.
          log(
            `Repair refused for ${sessionId.slice(0, 8)}: no project path to regenerate under (transcript left untouched)`,
          );
          return false;
        }

        let jsonl: string;
        let tailMessages: number | undefined;
        let targetSessionId = sessionId;

        if (isCodexSession) {
          ({ jsonl } = generateCodexJsonl(exportData, {
            sessionId,
            cwd: projectPath,
          }));
        } else {
          const TOKEN_BUDGET = CLAUDE_AUTO_TRIM_TARGET_TOKENS;
          tailMessages = chooseClaudeTailMessagesForTokenBudget(
            exportData,
            TOKEN_BUDGET,
          );
          if (shouldMaterializeFreshClaudeSession(failureReason)) {
            const generated = generateClaudeCodeJsonl(exportData, {
              tailMessages,
              cwd: projectPath,
            });
            jsonl = generated.jsonl;
            targetSessionId = generated.sessionId;
          } else {
            ({ jsonl } = generateClaudeCodeJsonl(exportData, {
              tailMessages,
              sessionId,
              cwd: projectPath,
            }));
          }
        }

        if (targetSessionId !== sessionId) {
          const { filePath: repairFilePath } = writeClaudeCodeSession(
            jsonl,
            targetSessionId,
            projectPath,
          );
          setPosition(repairFilePath, fs.statSync(repairFilePath).size);
          resumeHost().rebindConversationSession(
            sessionId,
            targetSessionId,
            convId,
          );
          if (titleCache[sessionId] && !titleCache[targetSessionId]) {
            titleCache[targetSessionId] = titleCache[sessionId];
            saveTitleCache(titleCache);
          }
          log(
            `Materialized fresh Claude session ${targetSessionId.slice(0, 8)} from stale ${sessionId.slice(0, 8)} (${exportData.messages.length} messages, tail=${tailMessages})`,
          );

          const resumed = await autoResumeSession(
            targetSessionId,
            titleCache,
            cwdOverride || projectPath,
            convId,
            agentTypeHint,
            opts,
          );
          if (resumed) {
            log(
              `Repair + resume succeeded for ${sessionId.slice(0, 8)} via fresh session ${targetSessionId.slice(0, 8)}`,
            );
            success = true;
            return true;
          }
        } else if (sessionFile) {
          const bakPath = sessionFile.path + ".bak";
          if (!fs.existsSync(bakPath)) {
            fs.copyFileSync(sessionFile.path, bakPath);
          }
          fs.writeFileSync(sessionFile.path, jsonl);
          if (isCodexSession) {
            log(
              `Repaired Codex JSONL for ${sessionId.slice(0, 8)} (${exportData.messages.length} messages)`,
            );
          } else {
            log(
              `Repaired JSONL for ${sessionId.slice(0, 8)} (${exportData.messages.length} messages, tail=${tailMessages})`,
            );
          }
        } else if (isCodexSession) {
          writeCodexSession(jsonl, sessionId, "rollout");
          log(`Wrote new Codex session file for ${sessionId.slice(0, 8)}`);
        } else {
          const { filePath: repairFilePath } = writeClaudeCodeSession(
            jsonl,
            sessionId,
            projectPath,
          );
          setPosition(repairFilePath, fs.statSync(repairFilePath).size);
          log(`Wrote new session file for ${sessionId.slice(0, 8)}`);
        }

        const resumed = await autoResumeSession(
          sessionId,
          titleCache,
          cwdOverride || projectPath,
          convId,
          agentTypeHint,
          opts,
        );
        if (resumed) {
          log(`Repair + resume succeeded for ${sessionId.slice(0, 8)}`);
          success = true;
          return true;
        }
      } catch (err) {
        if (isDeliveryVerdict(err)) throw err;
        log(
          `Convex regeneration failed for ${sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      try {
        const sessionFile = findSessionFile(sessionId);
        if (!sessionFile) return false;

        log(
          `Attempting surgical JSONL cleanup for ${sessionId.slice(0, 8)}...`,
        );
        const lines = fs
          .readFileSync(sessionFile.path, "utf-8")
          .split("\n")
          .filter((l) => l.trim());
        const cleanLines: string[] = [];
        let removed = 0;

        for (const line of lines) {
          try {
            const parsed = JSON.parse(line);
            const content = parsed.message?.content;
            if (Array.isArray(content)) {
              const hasCorruptToolResult = content.some(
                (c: any) =>
                  c.type === "tool_result" &&
                  c.content &&
                  typeof c.content === "string" &&
                  (c.content.includes("is not an object") ||
                    c.content.includes("undefined")),
              );
              if (hasCorruptToolResult) {
                removed++;
                continue;
              }
            }
            cleanLines.push(line);
          } catch {
            cleanLines.push(line);
          }
        }

        if (removed > 0) {
          const bakPath = sessionFile.path + ".bak";
          if (!fs.existsSync(bakPath)) {
            fs.copyFileSync(sessionFile.path, bakPath);
          }
          fs.writeFileSync(sessionFile.path, cleanLines.join("\n") + "\n");
          log(
            `Surgical cleanup: removed ${removed} corrupt entries from ${sessionId.slice(0, 8)}`,
          );

          const resumed = await autoResumeSession(
            sessionId,
            titleCache,
            cwdOverride,
            convId,
            agentTypeHint,
            opts,
          );
          if (resumed) {
            log(
              `Surgical repair + resume succeeded for ${sessionId.slice(0, 8)}`,
            );
            success = true;
            return true;
          }
        }
      } catch (err) {
        log(
          `Surgical cleanup failed for ${sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      return false;
    } finally {
      repairInFlight.delete(sessionId);
      const now = Date.now();
      if (success) {
        repairAttempts.delete(sessionId);
        if (conversationId) repairAttempts.delete(conversationId);
      } else {
        repairAttempts.set(sessionId, now);
        if (conversationId) repairAttempts.set(conversationId, now);
      }
    }
  })();

  repairInFlight.set(sessionId, promise);
  return promise;
}
