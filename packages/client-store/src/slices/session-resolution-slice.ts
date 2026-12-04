import type { InboxStoreState, InboxSession } from "../inbox-store";
import {
  sync,
  isParkedDispatchError,
  DispatchNotWiredError,
} from "../mutative-middleware";
import {
  rekeyPending,
  rekeyId,
  pendingLaunchReconfigure,
} from "../inbox/state/session-rekey";
import { isConvexId } from "@codecast/entities";
import { isHostedAgentType } from "@codecast/agent-clients/agentClients";
import { captureErrorViaSink } from "@platform/analytics/sink";
import type { Message } from "./messages-slice";

export type SessionResolutionDraft = Pick<InboxStoreState, "pending">;

export type SessionResolutionSliceDeps = {
  scheduleResolvedSessionContinuations: (
    convexId: string,
    launchReconfigure: Record<string, any> | null,
  ) => void;
  awaitResolvedSessionPreparation: (convexId: string) => Promise<void>;
  redrivePendingMessagesFor: (convexId: string, messages?: Message[]) => void;
  resumePostCreateBucketIntentFor: (
    convexId: string,
    explicitBucketId?: string,
  ) => void;
};

export type SessionResolutionSliceState = {};

export type SessionResolutionSliceActions = {
  _rekeySession: (sessionId: string, convexId: string) => void;
  resolveSessionId: (sessionId: string, convexId: string) => void;
  getConvexId: (id: string) => string | undefined;
  resolveLiveSessionId: (id: string) => string;
  trackSessionCreate: (stubId: string, promise: Promise<string>) => void;
  awaitSessionCreate: (stubId: string) => Promise<string> | undefined;
  awaitConvexId: (id: string) => Promise<string>;
  ensureSessionCreated: (id: string) => Promise<string>;
  healStrandedStub: (stubId: string) => Promise<string | null>;
  redrivePendingMessages: () => Promise<void>;
  resumePostCreateSessionIntents: () => void;
};

export type SessionResolutionSlice = SessionResolutionSliceState &
  SessionResolutionSliceActions;

export async function awaitTrackedSessionCreateResult(
  create: Promise<string>,
  timeoutMs = 30000,
): Promise<string> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      create,
      new Promise<string>((_, reject) => {
        timeout = setTimeout(
          () => reject(new SessionCreatePendingError()),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export class SessionCreatePendingError extends DispatchNotWiredError {
  constructor() {
    super("createSession", true);
    this.name = "SessionCreatePendingError";
    this.message = "Session creation is still pending durable delivery";
  }
}

export function createSessionResolutionSlice(
  set: any,
  get: () => InboxStoreState,
  deps: SessionResolutionSliceDeps,
): SessionResolutionSlice {
  return {
    _rekeySession: sync(function (
      this: SessionResolutionDraft,
      sessionId: string,
      convexId: string,
    ) {
      rekeyPending(this.pending, sessionId, convexId);
      rekeyId(this, sessionId, convexId);
    }),
    resolveSessionId: (sessionId: string, convexId: string) => {
      const launchReconfigure = pendingLaunchReconfigure(
        get().sessions[sessionId] || get().conversations[sessionId],
      );
      get()._rekeySession(sessionId, convexId);
      deps.scheduleResolvedSessionContinuations(convexId, launchReconfigure);
    },
    getConvexId: (id: string) => {
      if (isConvexId(id)) return id;
      const sessions = get().sessions as Record<string, InboxSession>;
      const session = Object.values(sessions).find(
        (s) => s.session_id === id || s._id === id,
      );
      return session && isConvexId(session._id) ? session._id : undefined;
    },
    resolveLiveSessionId: (id: string) => {
      const s = get();
      if (s.conversations[id] || s.sessions[id]) return id;
      return s.getConvexId(id) ?? id;
    },
    trackSessionCreate: (stubId: string, promise: Promise<string>) => {
      set((s: InboxStoreState) => ({
        pendingSessionCreates: {
          ...s.pendingSessionCreates,
          [stubId]: promise,
        },
      }));
      const clearTrackedCreate = () => {
        set((s: InboxStoreState) => {
          if (!s.pendingSessionCreates[stubId]) return s;
          const { [stubId]: _, ...rest } = s.pendingSessionCreates;
          return { pendingSessionCreates: rest };
        });
      };
      void promise.then(clearTrackedCreate, clearTrackedCreate);
    },
    awaitSessionCreate: (stubId: string) => {
      return get().pendingSessionCreates[stubId];
    },
    awaitConvexId: async (id: string): Promise<string> => {
      const resolved = get().getConvexId(id);
      if (resolved) {
        await deps.awaitResolvedSessionPreparation(resolved);
        return resolved;
      }
      let inFlight = get().awaitSessionCreate(id);
      if (
        !inFlight &&
        !isConvexId(id) &&
        (get().sessions[id] || get().conversations[id])
      ) {
        inFlight = get().ensureSessionCreated(id);
      }
      let parkedCreateError: unknown = null;
      if (inFlight) {
        let createError: unknown = null;
        try {
          const convexId = await awaitTrackedSessionCreateResult(inFlight);
          if (convexId) {
            await deps.awaitResolvedSessionPreparation(convexId);
            return convexId;
          }
        } catch (e) {
          if (isParkedDispatchError(e)) parkedCreateError = e;
          else createError = e;
        }
        const r2 = get().getConvexId(id);
        if (r2) {
          await deps.awaitResolvedSessionPreparation(r2);
          return r2;
        }
        if (createError)
          throw createError instanceof Error
            ? createError
            : new Error(String(createError));
      }
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 250));
        const r = get().getConvexId(id);
        if (r) {
          await deps.awaitResolvedSessionPreparation(r);
          return r;
        }
      }
      if (parkedCreateError) throw parkedCreateError;
      throw new Error("Session not yet created on server");
    },
    ensureSessionCreated: (id: string): Promise<string> => {
      const s = get();
      const real = s.getConvexId(id);
      if (real && isConvexId(real)) return Promise.resolve(real);
      const existing = s.pendingSessionCreates[id];
      if (existing) return existing;
      const stub = (s.sessions[id] || s.conversations[id]) as any;
      if (!stub || isConvexId(id)) return Promise.resolve(id);
      if (stub.forked_from) {
        const parentId =
          s.getConvexId(String(stub.forked_from)) ?? String(stub.forked_from);
        if (!isConvexId(parentId)) {
          return Promise.reject(
            new Error(
              "Fork parent unknown — fork again from the parent thread",
            ),
          );
        }
        const ready = s
          .convCommand(parentId, "forkFromMessage", {
            ...(stub._forkTargetAgentType
              ? { target_agent_type: stub._forkTargetAgentType }
              : stub.parent_message_uuid &&
                  stub.parent_message_uuid !== "agent-switch"
                ? { message_uuid: stub.parent_message_uuid }
                : {}),
            session_id: id,
          })
          .then((result: any) => {
            const convexId = result?.conversation_id;
            if (convexId && isConvexId(convexId))
              get().resolveForkSessionId(id, convexId);
            return (
              get().getConvexId(id) ?? (isConvexId(convexId) ? convexId : id)
            );
          });
        s.trackSessionCreate(id, ready);
        ready.catch(() => {});
        return ready;
      }
      if (
        !stub.project_path &&
        !stub.git_root &&
        !isHostedAgentType(stub.agent_type)
      ) {
        return Promise.reject(
          new Error("Pick a folder for this session before sending"),
        );
      }
      const ready = s.createSessionFromStub(id).then((convexId: string) => {
        if (convexId && isConvexId(convexId))
          get().resolveSessionId(id, convexId);
        return get().getConvexId(id) ?? (isConvexId(convexId) ? convexId : id);
      });
      s.trackSessionCreate(id, ready);
      ready.catch(() => {});
      return ready;
    },
    healStrandedStub: async (stubId: string): Promise<string | null> => {
      let realId: string;
      try {
        realId = await get().ensureSessionCreated(stubId);
      } catch (err) {
        console.error(`[stub-heal] re-create failed for ${stubId}`, err);
        captureErrorViaSink(
          err instanceof Error ? err : new Error(String(err)),
          {
            source: "stub-heal",
            stubId,
          },
        );
        return null;
      }
      if (!isConvexId(realId)) return null;
      const pending = get().pendingMessages[realId] || [];
      for (const m of pending as any[]) {
        if (
          m._isLocalQueue ||
          m._isSettled ||
          m.images?.some((image: any) => image.uploading)
        )
          continue;
        const content = m._dispatchContent || m.content || "";
        const storageIds = (m.images || [])
          .map((im: any) => im.storage_id)
          .filter((sid: any): sid is string => typeof sid === "string");
        if (!content.trim() && storageIds.length === 0) continue;
        get().sendMessage(
          realId,
          content,
          storageIds.length ? storageIds : undefined,
          m._clientId || m._id,
        );
      }
      return realId;
    },
    redrivePendingMessages: async () => {
      const userId = get().currentUser?._id;
      for (const [convId, messages] of Object.entries(
        get().pendingMessages,
      ) as [string, Message[]][]) {
        if (!isConvexId(convId)) continue;
        for (const message of messages) {
          if (message._isFailed || message._isSettled || message._isLocalQueue)
            continue;
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          const state = get();
          if (state.currentUser?._id !== userId) return;
          const latest = state.pendingMessages[convId]?.find(
            (m: Message) => m._id === message._id,
          );
          if (latest) deps.redrivePendingMessagesFor(convId, [latest]);
        }
      }
    },
    resumePostCreateSessionIntents: () => {
      const state = get();
      const ids = new Set([
        ...Object.keys(state.sessions),
        ...Object.keys(state.conversations),
      ]);
      for (const id of ids) {
        if (isConvexId(id)) deps.resumePostCreateBucketIntentFor(id);
      }
    },
  };
}
