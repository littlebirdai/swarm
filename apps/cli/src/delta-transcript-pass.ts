import * as fs from "fs";
import * as path from "path";
import {
  type RawMessage,
  runTranscriptPass,
  transcriptOutOfScope,
  transcriptRetryOwners,
  captureTranscriptMapping,
  flushPendingTranscript,
  retainPendingTranscript,
  transcriptWriter,
  transcriptRetries,
  commitTranscriptIngest,
} from "./transcript-pass-support.js";
import type { ConversationCache } from "./daemon-commands/dependencies.js";
import {
  ingestSource,
  samePersistedFile,
  provenSyncedPrefix,
  readTranscriptIngest,
  computeIngestSyncDelta,
} from "./workers/ingest-client.js";
import { getSyncRecord, markExamined } from "./syncLedger.js";
import {
  piSyncedSigs,
  type PendingMessages,
  syncStats,
} from "./transcript-pass-state.js";
import { log, logConvexFailure, logTranscriptFailure } from "./daemon-log.js";
import { extractGrokCwd, isGrokInternalSession } from "./parser.js";
import { decodeGrokCwdSlug } from "./transcriptDirWatcher.js";
import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import type { IngestJob } from "./workers/ingestTypes.js";
import { type SyncService, AuthExpiredError } from "./syncService.js";
import type { RetryQueue } from "@codecast/transcript-ingest/retry-queue";
import { decodePiCwdSlug } from "./projectPathResolver.js";
import { withMirrorSynced, writeMirrorSynced } from "./cloudAgents/index.js";
import { matchStartedStub, adoptStartedStub } from "./started-stub-adoption.js";
import { cloudMirrorRepoFacts } from "./cloudAgents/poll.js";
import { resolveTurnEndStatus } from "./transcript-turn-status.js";
import { passHost } from "./transcript-pass-host.js";

// A restarted daemon starts with piSyncedSigs empty, and an empty map re-sends
// the whole transcript. The ledger survives the restart with the watermark of
// what was synced; when the file is the same one (identity), for the same
// session and still the same conversation, the prefix that hashes to that
// watermark is exactly what the server already has. Seeds the map and returns
// it, or null so the caller falls back to a full idempotent re-sync. Seeding
// only ever holds messages present in the file now, so it cannot orphan any.
async function restoreSyncedSignatures(
  ingest: { messages: RawMessage[]; signatures?: string[] },
  sessionId: string,
  cache: ConversationCache,
): Promise<Map<string, string> | null> {
  const source = ingestSource(ingest);
  const record = source ? getSyncRecord(source.file) : null;
  const g = record?.sourceGeneration;
  if (
    !source ||
    !g ||
    !ingest.signatures ||
    g.unit !== "signatures" ||
    typeof g.watermark !== "string"
  )
    return null;
  if (g.client !== source.client || g.sessionId !== sessionId) return null;
  if (!samePersistedFile(g, source.identity)) return null;
  if (!record!.conversationId || cache[sessionId] !== record!.conversationId)
    return null;
  const seeded = await provenSyncedPrefix(ingest.messages, ingest.signatures, [
    g.watermark,
    g.settledWatermark,
  ]);
  if (seeded) piSyncedSigs.set(source.file, seeded);
  return seeded;
}

/**
 * Write a transcript codecast REBUILT for a delta-synced client (pi) so the
 * watcher ingests only what the client appends afterwards. The delta sync has
 * no file position: every pass re-parses the whole file and syncs whatever is
 * not in `piSyncedSigs`, so a rebuilt file — the conversation's own history —
 * would be synced back into the conversation under fresh uuids (a duplicate
 * "PONG" on 2026-09-06). The file is written to a staging name the watcher's
 * `.jsonl` filter ignores, ingested once through the same worker to obtain the
 * exact signatures, registered as synced under the final path, then renamed
 * into place.
 */
export async function writeRebuiltDeltaTranscript(
  client: "pi",
  content: string,
  finalPath: string,
  sessionId: string,
): Promise<void> {
  const staging = `${finalPath}.codecast-rebuild`;
  fs.mkdirSync(path.dirname(finalPath), { recursive: true });
  fs.writeFileSync(staging, content);
  try {
    const ingest = await readTranscriptIngest({
      client,
      file: staging,
      sessionId,
      offset: 0,
    });
    const { nextSynced } = await computeIngestSyncDelta(
      ingest.messages,
      ingest.signatures!,
      new Map(),
    );
    piSyncedSigs.set(path.resolve(finalPath), nextSynced);
  } catch (err) {
    log(
      `Rebuilt ${client} transcript baseline failed for ${sessionId.slice(0, 8)} (history may re-sync): ${err instanceof Error ? err.message : String(err)}`,
      "warn",
    );
  }
  fs.renameSync(staging, finalPath);
}

// One message's sync signature: the whole serialized message. A grok assistant
// message GROWS under an unchanged uuid across parses — content/thinking chunks
// stream in, toolCalls attach, turn_completed stamps stopReason — so equality
// must compare the payload, not just the uuid. pi messages land as complete
// JSONL lines and never change, so for them this degrades to the old uuid-only
// behavior (the signature compares equal on every later pass).
export function messageSyncSig(m: unknown): string {
  return JSON.stringify(m);
}

// Pure delta between the parser's current active branch and what was already
// synced. `newMessages` are active messages not yet synced OR whose signature
// changed since their last sync (sent via addMessages, which upserts by uuid and
// patches a changed payload in place). `orphanUuids` are synced uuids no longer
// on the active branch — the abandoned branch's turns, deleted so the synced
// conversation equals the active branch exactly (never a splice). `nextSynced`
// is the active branch's uuid -> signature map, stored after a clean sync.
// Because pi's active branch is the unique parentId chain to the leaf, two branches
// that share a uuid at any index share the whole prefix below it — so a set diff
// catches every divergence (same-length, shrink, or mid-prefix), not just growth.
export function computePiSyncDelta<T extends { uuid?: string }>(
  activeMessages: T[],
  syncedSigs: ReadonlyMap<string, string>,
): {
  newMessages: T[];
  orphanUuids: string[];
  nextSynced: Map<string, string>;
} {
  const nextSynced = new Map<string, string>();
  const newMessages: T[] = [];
  for (const m of activeMessages) {
    // A message with no uuid can't be deduped or tracked; the pi/grok parsers
    // always set one, so this branch only satisfies the optional type — treat it
    // as new.
    if (!m.uuid) {
      newMessages.push(m);
      continue;
    }
    const sig = messageSyncSig(m);
    nextSynced.set(m.uuid, sig);
    if (syncedSigs.get(m.uuid) !== sig) newMessages.push(m);
  }
  const orphanUuids: string[] = [];
  for (const uuid of syncedSigs.keys()) {
    if (!nextSynced.has(uuid)) orphanUuids.push(uuid);
  }
  return { newMessages, orphanUuids, nextSynced };
}

// ── grok transcript-path helpers ─────────────────────────────────────────────
// updates.jsonl carries no cwd. The authoritative source is the sibling
// summary.json (`info.cwd`, unencoded — and correct across session-dir
// relocation); the %-encoded grandparent dir name is the fallback (lossless
// except for grok's long-path hash dirs, where decode returns null).
export function grokSessionCwdFromTranscriptPath(
  updatesPath: string,
): string | undefined {
  try {
    const summaryPath = path.join(path.dirname(updatesPath), "summary.json");
    if (fs.existsSync(summaryPath)) {
      const cwd = extractGrokCwd(fs.readFileSync(summaryPath, "utf-8"));
      if (cwd) return cwd;
    }
  } catch {}
  return (
    decodeGrokCwdSlug(path.basename(path.dirname(path.dirname(updatesPath)))) ??
    undefined
  );
}

// True when the session dir's summary.json marks it grok-internal (a subagent /
// subagent_fork child, or hidden). Such sessions must never surface as top-level
// codecast conversations — grok runs its own subagents and each writes a full
// sibling session dir. A missing or unreadable summary means "not internal":
// summary.json can land moments after the first updates, and skipping on absence
// would drop the opening messages of every real session.
export function isGrokInternalSessionDir(updatesPath: string): boolean {
  try {
    const summaryPath = path.join(path.dirname(updatesPath), "summary.json");
    if (!fs.existsSync(summaryPath)) return false;
    return isGrokInternalSession(fs.readFileSync(summaryPath, "utf-8"));
  } catch {
    return false;
  }
}

// pi, grok, and muse share this whole-file delta sync pipeline: all are file-per-session
// JSONL clients whose parser rebuilds the ACTIVE branch each pass (pi's parentId
// chain, grok's rewind filter), so sync is the same computePiSyncDelta diff —
// upsert the new turns, delete the orphaned ones. Everything client-specific is
// parameterized here; the wrappers below (processPiSession / processGrokSession /
// processMuseSession) are what the watcher registrations bind.
export async function processTranscriptDeltaSession(
  ...args: Parameters<typeof processTranscriptDeltaSessionPass>
): Promise<void> {
  return runTranscriptPass(args[2], path.resolve(args[1]), () =>
    processTranscriptDeltaSessionPass(...args),
  );
}

/** A cloud agent's mirror (cloudAgents/): synced as a session of the agent type its provider runs under. Claude is spelled claude_code on the server and has no cloud provider. */
export type CloudMirrorSource = {
  mirror: Exclude<Extract<AgentClientId, IngestJob["client"]>, "claude">;
};

async function processTranscriptDeltaSessionPass(
  source:
    | Extract<AgentClientId, "pi" | "grok" | "muse" | "cursor" | "antigravity">
    | CloudMirrorSource,
  filePath: string,
  sessionId: string,
  syncService: SyncService,
  userId: string,
  teamId: string | undefined,
  conversationCache: ConversationCache,
  retryQueue: RetryQueue,
  pendingMessages: PendingMessages,
  updateStateCallback: () => void,
): Promise<void> {
  const client = typeof source === "string" ? source : source.mirror;
  const mirror = typeof source !== "string";
  const cloudAgents = passHost().cloudAgents();
  try {
    // grok-internal children (subagents, hidden sessions) sync through their
    // parent's transcript; ingesting them here would mint a top-level codecast
    // conversation per subagent.
    const ingest = await readTranscriptIngest({
      client,
      file: filePath,
      sessionId,
      offset: 0,
      ...(mirror ? { mirror } : {}),
    });
    // An Antigravity conversation another conversation started (a subagent,
    // conversation_summaries.db names its parent) is skipped the same way.
    if (
      (client === "grok" || client === "antigravity") &&
      ingest.metadata.internal
    )
      return;
    const allMessages = ingest.messages;
    // A transient empty/corrupt parse must be a no-op, never a signal to delete the
    // synced conversation (orphan detection below would treat every synced uuid as
    // abandoned).
    if (allMessages.length === 0) return;
    // Authoritative project path is the transcript's own record of its cwd
    // (pi: the session header; grok: the sibling summary.json); the containing
    // slug dir decodes back to it only lossily (see decodePiCwdSlug — and
    // grok's long-path hash dirs don't decode at all).
    const projectPath =
      client === "pi" && !mirror
        ? (ingest.metadata.cwd ??
          decodePiCwdSlug(path.basename(path.dirname(filePath))))
        : mirror ||
            client === "muse" ||
            client === "cursor" ||
            client === "antigravity"
          ? // muse's date-sharded dirs carry no cwd — only the log's own
            // route_facts record (ingest metadata) can place the session.
            // cursor's projects/<slug> dir is lossy; its chat meta.json is not,
            // and neither is a cloud mirror's. agy's brain/<uuid>/ dirs carry no
            // cwd either; conversation_summaries.db does (ingest metadata).
            (ingest.metadata.cwd ?? undefined)
          : (ingest.metadata.cwd ??
            decodeGrokCwdSlug(
              path.basename(path.dirname(path.dirname(filePath))),
            ) ??
            undefined);
    // Cursor's transcripts and cloud mirrors are judged at their watcher's
    // event, which can find a Cursor folder the transcript does not record.
    if (
      !mirror &&
      client !== "cursor" &&
      transcriptOutOfScope(client, sessionId, projectPath)
    )
      return;
    const restored = piSyncedSigs.get(filePath)
      ? undefined
      : await restoreSyncedSignatures(ingest, sessionId, conversationCache);
    const syncedSigs =
      piSyncedSigs.get(filePath) ??
      (mirror
        ? withMirrorSynced(
            restored ?? null,
            filePath,
            conversationCache[sessionId],
          )
        : restored) ??
      new Map<string, string>();
    const { newMessages, orphanUuids, nextSynced } =
      await computeIngestSyncDelta(allMessages, ingest.signatures!, syncedSigs);
    // A mirror a restart re-announces, or one whose title alone moved, has
    // nothing new to sync and still needs its session kept.
    let keptConversation = mirror ? conversationCache[sessionId] : undefined;
    // Another live device hosts it: that device syncs its transcript, never both.
    // A mirror this device has not synced yet asks once its conversation exists, below.
    const hostedHere = keptConversation
      ? await cloudAgents.keepSession(
          sessionId,
          keptConversation,
          ingest.metadata,
        )
      : true;
    if ((newMessages.length === 0 && orphanUuids.length === 0) || !hostedHere) {
      markExamined(ingestSource(ingest)?.file ?? filePath);
      // Nothing to send: every row is proven synced, the set a later rewrite is judged against.
      if (mirror && keptConversation && hostedHere) {
        try {
          writeMirrorSynced(filePath, keptConversation, nextSynced.keys());
        } catch {}
      }
      return;
    }

    let conversationId = conversationCache[sessionId];

    if (!conversationId) {
      try {
        // A cloud agent codecast started is bound when it is created (the
        // registry's bindSession); any other is not a pane codecast launched,
        // so it never takes over a local session started in the same folder.
        const matchedStartedConversation = mirror
          ? null
          : ((await matchStartedStub(client, sessionId, projectPath))
              ?.conversationId ?? null);
        if (matchedStartedConversation) {
          conversationId = await adoptStartedStub(
            client,
            matchedStartedConversation,
            sessionId,
            projectPath,
            conversationCache,
          );
        } else {
          // A worker another session forked (a Cursor Cloud multitask worker)
          // nests under its parent's conversation; wait for the parent to exist.
          const parentSessionId = ingest.metadata.parentSessionId;
          const parentConversationId = parentSessionId
            ? conversationCache[parentSessionId]
            : undefined;
          // A branch of a cloud agent's session (a Codex Cloud task's other
          // attempt) is a fork of its parent's conversation at the message they
          // part at, sharing the history before it; it waits for the parent too.
          const forkOfSessionId = ingest.metadata.forkOf;
          const forkedFrom = forkOfSessionId
            ? conversationCache[forkOfSessionId]
            : undefined;
          if (
            (parentSessionId && !parentConversationId) ||
            (forkOfSessionId && !forkedFrom)
          ) {
            transcriptRetryOwners.defer(path.resolve(filePath), sessionId);
            return;
          }
          const forkPoint = forkedFrom
            ? allMessages.findIndex(
                (m) => m.uuid === ingest.metadata.forkAtUuid,
              )
            : -1;
          const finishCreate = captureTranscriptMapping(
            sessionId,
            conversationCache,
          );
          conversationId = await syncService.createConversation({
            userId,
            teamId,
            sessionId,
            agentType: client,
            projectPath,
            slug: undefined,
            ...(parentConversationId
              ? { title: ingest.metadata.agentName }
              : passHost().deltaSessionTitle(
                  ingest.metadata,
                  allMessages,
                  mirror,
                )),
            startedAt: allMessages[0]?.timestamp,
            parentMessageUuid: undefined,
            // A cloud agent placed in this machine's checkout takes only which
            // repository it is from it: the branch is the agent's (onGit).
            gitInfo: projectPath
              ? await passHost()
                  .getGitInfo(projectPath)
                  .then((g) => (mirror ? cloudMirrorRepoFacts(g) : g))
              : undefined,
            ...(parentConversationId
              ? {
                  parentConversationId,
                  isSubagent: true,
                  subagentDescription: ingest.metadata.agentName,
                }
              : {}),
            ...(forkedFrom && ingest.metadata.forkAtUuid
              ? {
                  fork: {
                    from: forkedFrom,
                    atUuid: ingest.metadata.forkAtUuid,
                    copied: forkPoint + 1,
                    ...(forkPoint >= 0
                      ? { cutoff: allMessages[forkPoint].timestamp }
                      : {}),
                  },
                }
              : {}),
          });
          conversationId = finishCreate(conversationId);
          conversationCache[sessionId] = conversationId;
          passHost().saveConversationCache(conversationCache);
          log(
            `Created conversation ${conversationId} for ${client} session ${sessionId}`,
          );
          // The server hands back the conversation another device already made
          // for this agent: when that device hosts it, it alone writes the transcript.
          if (mirror) {
            keptConversation = conversationId;
            if (
              !(await cloudAgents.keepSession(
                sessionId,
                conversationId,
                ingest.metadata,
              ))
            ) {
              markExamined(ingestSource(ingest)?.file ?? filePath);
              return;
            }
          }

          if ((global as any).activeSessions) {
            (global as any).activeSessions.set(conversationId, {
              sessionId,
              conversationId,
              projectPath: "",
            });
          }

          if (
            !(await flushPendingTranscript(
              pendingMessages,
              sessionId,
              conversationId,
              conversationCache,
              syncService,
            ))
          )
            return;
        }
      } catch (err) {
        if (err instanceof AuthExpiredError) {
          if (passHost().handleAuthFailure()) {
            transcriptRetryOwners.defer(path.resolve(filePath), sessionId);
            log("⚠️  Authentication expired - sync paused");
            return;
          }
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        log(
          `Failed to create ${client} conversation, queueing for retry: ${errMsg}`,
        );

        await retainPendingTranscript(
          pendingMessages,
          sessionId,
          newMessages,
          filePath,
          ingest.fileSize,
        );
        transcriptWriter.queueConversation(
          retryQueue,
          {
            userId,
            teamId,
            sessionId,
            agentType: client,
            ...passHost().deltaSessionTitle(
              ingest.metadata,
              allMessages,
              mirror,
            ),
            startedAt: allMessages[0]?.timestamp,
          },
          errMsg,
        );
        return;
      }
    }

    // A pure branch switch back onto a shorter branch produces no new turns, only
    // orphans — skip the empty batch and go straight to cleanup.
    let conversationRecreated = false;
    if (newMessages.length > 0) {
      const batchResult = await transcriptWriter.syncMessages(
        newMessages,
        conversationId,
        syncService,
        retryQueue,
        pendingMessages,
        sessionId,
        conversationCache,
      );
      if (batchResult.authExpired) {
        log("⚠️  Authentication expired - sync paused");
        return; // leave the synced set unadvanced so the next pass retries
      }
      if (!batchResult.accepted && !batchResult.conversationNotFound) return;
      if (batchResult.conversationNotFound) {
        if (conversationCache[sessionId] !== conversationId) return;
        conversationRecreated = true;
        log(
          `Conversation ${conversationId} not found, invalidating cache and recreating...`,
        );
        delete conversationCache[sessionId];
        passHost().saveConversationCache(conversationCache);

        try {
          const finishCreate = captureTranscriptMapping(
            sessionId,
            conversationCache,
          );
          conversationId = await syncService.createConversation({
            userId,
            teamId,
            sessionId,
            agentType: client,
            ...passHost().deltaSessionTitle(
              ingest.metadata,
              allMessages,
              mirror,
            ),
            startedAt: allMessages[0]?.timestamp,
          });
          conversationId = finishCreate(conversationId);
          conversationCache[sessionId] = conversationId;
          passHost().saveConversationCache(conversationCache);
          log(
            `Recreated conversation ${conversationId} for ${client} session ${sessionId}`,
          );
          // Fresh conversation: rebuild it from the FULL active branch, not just the
          // delta (the shared prefix isn't there anymore). No orphans to clean.
          const retryResult = await transcriptWriter.syncMessages(
            allMessages,
            conversationId,
            syncService,
            retryQueue,
            pendingMessages,
            sessionId,
            conversationCache,
            [sessionId],
          );
          if (!retryResult.accepted) return;
        } catch (retryErr) {
          const retryErrMsg =
            retryErr instanceof Error ? retryErr.message : String(retryErr);
          transcriptRetries.add(sessionId);
          log(
            `Failed to recreate ${client} conversation and add messages: ${retryErrMsg}`,
          );
          return;
        }
      }
    }

    // Branch-switch cleanup: delete the abandoned branch's already-synced turns so
    // the conversation equals the active branch exactly (never a splice). On a delete
    // failure keep the orphans in the synced set so the next pass retries rather than
    // stranding them permanently.
    let finalSynced = nextSynced;
    // Cursor (and a cloud mirror) truncates and rewrites its whole transcript
    // on every save, so a read can land mid-rewrite and miss the tail. Only a
    // file that has held still since the read may retract messages; otherwise
    // keep them for the next pass.
    const orphansSettled =
      (client !== "cursor" && !mirror) ||
      (await transcriptHeldStill(filePath, ingest.fileSize));
    if (orphanUuids.length > 0 && !conversationRecreated && !orphansSettled) {
      finalSynced = new Map(nextSynced);
      for (const uuid of orphanUuids)
        finalSynced.set(uuid, syncedSigs.get(uuid) ?? "");
    } else if (orphanUuids.length > 0 && !conversationRecreated) {
      try {
        await syncService.deleteMessagesByUuid(conversationId, orphanUuids);
        log(
          `Deleted ${orphanUuids.length} orphaned ${client} message(s) after branch switch for session ${sessionId}`,
        );
      } catch (err) {
        logConvexFailure(err);
        finalSynced = new Map(nextSynced);
        transcriptRetryOwners.defer(path.resolve(filePath), sessionId);
        for (const uuid of orphanUuids)
          finalSynced.set(uuid, syncedSigs.get(uuid) ?? "");
      }
    }

    await commitTranscriptIngest(
      ingest,
      sessionId,
      conversationId,
      conversationCache,
      () => {
        piSyncedSigs.set(filePath, finalSynced);
      },
      [sessionId],
      finalSynced,
    );
    if (mirror && conversationId) {
      try {
        writeMirrorSynced(filePath, conversationId, finalSynced.keys());
      } catch (err) {
        log(
          `Could not keep the synced rows of ${sessionId.slice(0, 12)}: ${err instanceof Error ? err.message : String(err)}`,
          "warn",
        );
      }
    }
    log(
      `Synced ${newMessages.length} ${client} messages for session ${sessionId}`,
    );
    syncStats.messagesSynced += newMessages.length;
    syncStats.sessionsActive.add(sessionId);
    // A cloud agent has no local process to find: the registry hosts it below.
    if (!mirror) passHost().tryRegisterSessionProcess(sessionId, client);

    if (conversationId) {
      // A cloud agent's session is hosted by this daemon (keepSession, kept
      // above unless the conversation was just recreated). Its row must exist
      // before the status below, which the server drops for a session it does
      // not know (a task is mirrored once running and once done, so a dropped
      // "working" is never sent again).
      if (mirror && conversationId !== keptConversation)
        await cloudAgents.keepSession(
          sessionId,
          conversationId,
          ingest.metadata,
        );
      // Status is transcript-driven, like opencode's (8347): these clients'
      // panes are excluded from reconcileStatusFromPane (grok's ❯ composer
      // stays visible mid-turn and lies "idle"; pi/opencode have no glyph), so
      // the transcript tail is the settle signal — turn_completed (grok) / a
      // terminal stop (pi) flips the session out of "working" into its
      // turn-end verdict. The final tail always reaches here: turn_completed
      // stamps stopReason on the last assistant message, which changes its
      // messageSyncSig and re-opens the delta.
      const turn = ingest.metadata.turn ?? "unknown";
      passHost().sendAgentStatus(
        syncService,
        conversationId,
        sessionId,
        turn === "idle"
          ? resolveTurnEndStatus(sessionId, {
              path: filePath,
              agentType: client,
            })
          : "working",
      );
    }

    updateStateCallback();
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logTranscriptFailure(
      `Error processing ${client} session file ${filePath}`,
      errMsg,
    );
    throw err;
  }
}

async function transcriptHeldStill(
  filePath: string,
  sizeAtRead: number,
  settleMs = 1500,
): Promise<boolean> {
  await new Promise((resolve) => setTimeout(resolve, settleMs));
  try {
    const st = await fs.promises.stat(filePath);
    return st.size === sizeAtRead && Date.now() - st.mtimeMs >= settleMs;
  } catch {
    return false;
  }
}

export const processPiSession = processTranscriptDeltaSession.bind(null, "pi");

export const processGrokSession = processTranscriptDeltaSession.bind(
  null,
  "grok",
);

export const processMuseSession = processTranscriptDeltaSession.bind(
  null,
  "muse",
);

export const processAntigravitySession = processTranscriptDeltaSession.bind(
  null,
  "antigravity",
);
