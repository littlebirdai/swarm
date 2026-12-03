import type { InboxStoreState } from "../inbox-store";
import { action, sync } from "../mutative-middleware";
import {
  broadcastGesture,
  BRIDGED_FIELDS,
  type BridgedField,
} from "../gesture-bridge";
import { bridgeUserId } from "../inbox/utils/viewer-id";

export type ConversationEditsDraft = Pick<
  InboxStoreState,
  "conversations" | "currentConversation" | "sessions"
>;

export type ConversationEditsSliceState = {};

export type ConversationEditsSliceActions = {
  switchProject: (convId: string, path: string) => void;
  patchConversation: (id: string, fields: Record<string, any>) => void;
  flushResolvedSessionFields: (id: string, fields: Record<string, any>) => void;
  _clearPostCreateBucketIntent: (
    conversationId: string,
    bucketId: string,
  ) => void;
  applyUndoPatches: (
    patches: Record<string, Record<string, Record<string, any>>>,
  ) => void;
  updateSessionProject: (id: string, projectPath: string) => void;
  setConversationAgent: (id: string, agentType: string) => void;
  setConversationAgentDefinition: (id: string, name: string | null) => void;
  setConversationModel: (
    id: string,
    opts: {
      model?: string | null;
      effort?: string | null;
    },
  ) => void;
  setStableContextPrefs: (
    id: string,
    prefs: {
      mode?: string | null;
      exclude?: string[] | null;
    },
  ) => void;
  switchAgent: (currentId: string, targetAgentType: string) => string;
};

export type ConversationEditsSlice = ConversationEditsSliceState &
  ConversationEditsSliceActions;

function pickBridgedFields(
  fields: Record<string, any>,
): Partial<Record<BridgedField, number | boolean | null>> | null {
  let out: Partial<Record<BridgedField, number | boolean | null>> | null = null;
  for (const field of BRIDGED_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(fields, field)) continue;
    const value = fields[field];
    if (
      value !== null &&
      typeof value !== "number" &&
      typeof value !== "boolean"
    )
      continue;
    out ??= {};
    out[field] = value;
  }
  return out;
}

export function createConversationEditsSlice(): ConversationEditsSlice {
  return {
    switchProject: action(function (
      this: ConversationEditsDraft,
      convId: string,
      path: string,
    ) {
      if (this.sessions[convId]) {
        this.sessions[convId].project_path = path;
        this.sessions[convId].git_root = path;
      }
      if (!this.conversations[convId]) {
        this.conversations[convId] = { _id: convId } as any;
      }
      this.conversations[convId].project_path = path;
      this.conversations[convId].git_root = path;
    }),
    patchConversation: action(function (
      this: ConversationEditsDraft,
      id: string,
      fields: Record<string, any>,
    ) {
      if (this.sessions[id]) Object.assign(this.sessions[id], fields);
      if (!this.conversations[id]) this.conversations[id] = { _id: id } as any;
      Object.assign(this.conversations[id], fields);
      const bridged = pickBridgedFields(fields);
      if (bridged)
        broadcastGesture(
          { kind: "fields", id, fields: bridged, ts: Date.now() },
          bridgeUserId(this),
        );
    }),
    flushResolvedSessionFields: action(function (
      _id: string,
      _fields: Record<string, any>,
    ) {}),
    _clearPostCreateBucketIntent: sync(function (
      this: ConversationEditsDraft,
      conversationId: string,
      bucketId: string,
    ) {
      const clear = (row: any) => {
        if (row?._postCreateBucketId === bucketId) {
          delete row._postCreateBucketId;
        }
      };
      clear(this.sessions[conversationId]);
      clear(this.conversations[conversationId]);
    }),
    applyUndoPatches: action(function (
      _patches: Record<string, Record<string, Record<string, any>>>,
    ) {}),
    updateSessionProject: action(function (
      this: ConversationEditsDraft,
      id: string,
      projectPath: string,
    ) {
      if (this.sessions[id]) {
        this.sessions[id].project_path = projectPath;
        this.sessions[id].git_root = projectPath;
      }
      if (!this.conversations[id]) {
        this.conversations[id] = { _id: id } as any;
      }
      this.conversations[id].project_path = projectPath;
      this.conversations[id].git_root = projectPath;
    }),
    setConversationAgent: action(function (
      this: ConversationEditsDraft,
      id: string,
      agentType: string,
    ) {
      for (const coll of ["sessions", "conversations"] as const) {
        const row = this[coll][id] as any;
        if (!row) continue;
        row.agent_type = agentType;
        row.model = undefined;
        row.effort = undefined;
      }
      if (this.currentConversation.conversationId === id) {
        this.currentConversation.agentType = agentType;
      }
    }),
    setConversationAgentDefinition: action(function (
      this: ConversationEditsDraft,
      id: string,
      name: string | null,
    ) {
      for (const row of [this.sessions[id], this.conversations[id]] as any[]) {
        if (!row) continue;
        row.agent_definition = name ?? undefined;
      }
    }),
    setConversationModel: action(function (
      this: ConversationEditsDraft,
      id: string,
      opts: {
        model?: string | null;
        effort?: string | null;
      },
    ) {
      for (const row of [this.sessions[id], this.conversations[id]] as any[]) {
        if (!row) continue;
        if (opts.model !== undefined) row.model = opts.model ?? undefined;
        if (opts.effort !== undefined) row.effort = opts.effort ?? undefined;
      }
    }),
    setStableContextPrefs: sync(function (
      this: ConversationEditsDraft,
      id: string,
      prefs: {
        mode?: string | null;
        exclude?: string[] | null;
      },
    ) {
      for (const row of [this.sessions[id], this.conversations[id]] as any[]) {
        if (!row) continue;
        if (prefs.mode !== undefined) row.stable_mode = prefs.mode ?? undefined;
        if (prefs.exclude !== undefined)
          row.stable_exclude = prefs.exclude?.length
            ? prefs.exclude
            : undefined;
      }
    }),
    switchAgent: sync(function (
      this: ConversationEditsDraft,
      currentId: string,
      targetAgentType: string,
    ) {
      if (this.sessions[currentId])
        this.sessions[currentId].agent_type = targetAgentType;
      if (this.conversations[currentId])
        this.conversations[currentId].agent_type = targetAgentType;
      if (this.currentConversation.conversationId === currentId) {
        this.currentConversation.agentType = targetAgentType;
      }
      return currentId;
    }),
  };
}
