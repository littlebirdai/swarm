import { pinnableAgentIds } from "@codecast/agent-clients/agentPins";
import {
  CLOUD_SESSION_SOURCES,
  type CloudSessionSource,
} from "@codecast/agent-clients/cloudSessionSync";
import type {
  AgentChainSpec,
  AgentDefinitionSpec,
} from "@codecast/agents/agentDefinitions";
import { formatCapabilitySlug } from "@codecast/capabilities/capabilities";
import { permissionRuleKey } from "@codecast/policy/permissionRules";
import {
  cleanSecretEdit,
  type SecretMeta,
  type SecretMetaEdit,
} from "@codecast/secrets/secrets";
import { planSyncChange } from "@codecast/team/syncPlan";
import { mergeNotificationSettingsPatch } from "../../lib/notificationTypes";
import { activeWorkspaceKey } from "../../lib/workspaceScope";
import { REGISTRY_SYNC_OPTS } from "../clientSyncRegistry";
import { action, asyncAction, sync } from "../mutativeMiddleware";
import type { PendingEntry } from "../syncProtocol";
import { quantizePresence } from "./teams-slice";

export interface CapabilityBindingRow {
  _id: string;
  user_id?: string;
  team_id?: string;
  capability_slug: string;
  scope_kind: string;
  scope_key: string;
  enabled: boolean;
  config?: Record<string, string>;
  client_filter?: string[];
  min_client_version?: string;
  client_key?: string;
  created_by?: string;
  updated_at: number;
}

export type MyProfilePatch = Partial<
  Record<"name" | "title" | "bio" | "timezone", string>
> & {
  status?: "available" | "busy" | "away";
};

export const SETTINGS_SYNC_OPTS = {
  currentUser: {
    ...REGISTRY_SYNC_OPTS.currentUser,
    normalize: quantizePresence,
  },
};

export type SettingsDraft = {
  currentUser: any | null;
  userSkills?: string;
  teamMembers: any[];
  notifications: Record<string, any>;
  weeklyCards?: Record<string, any>;
  capabilityState: Record<string, any>;
  capabilityBindings: Record<string, CapabilityBindingRow>;
  teamKitItems?: Record<string, any>;
  issueSyncSources: Record<string, any>;
  permissionRules: Record<string, any>;
  agentDefinitions: Record<string, any>;
  agentChains: Record<string, any>;
  secrets: Record<string, any>;
  secretHistory: Record<string, any>;
  pending: Record<string, PendingEntry>;
  clientState: { ui?: { active_team_id?: string } };
};

export type SettingsSliceState = {
  capabilityState: Record<string, any>;
  capabilityBindings: Record<string, CapabilityBindingRow>;
  currentUser: any | null;
  userSkills?: string;
};

export type SettingsSliceActions = {
  setCapabilityBinding: (opts: {
    capability_slug: string;
    scope_kind: string;
    scope_key?: string;
    enabled: boolean;
    team_id?: string;
    client_key?: string;
  }) => void;
  shareToKit: (opts: {
    kind: string;
    name: string;
    description?: string;
    device_id: string;
    workspace: string;
    team_id?: string;
    owner_id: string;
    client_key?: string;
  }) => void;
  removeKitItem: (itemId: string) => void;
  grantKitConsent: (opts: {
    device_id: string;
    slug: string;
    hash: string;
  }) => void;
  adoptKitItem: (opts: {
    device_id: string;
    slug: string;
    hash: string;
  }) => void;
  setMyStatus: (status: "available" | "busy" | "away") => void;
  updateMyProfile: (patch: MyProfilePatch) => void;
  setWeeklyCardEnabled: (enabled: boolean) => void;
  setWeeklyCardOptions: (
    cardId: string,
    opts: { show_projects?: boolean; show_tokens?: boolean },
  ) => void;
  setWalkiePref: (pref: "team" | "off") => void;
  adoptTimezone: (timezone: string) => void;
  setCloudSessionSync: (source: CloudSessionSource, enabled: boolean) => void;
  syncFolder: (folder: string) => void;
  snoozeWalkie: (until: number) => number;
  markNotificationRead: (id: string) => void;
  markAllNotificationsRead: () => void;
  addIssueSyncSource: (opts: {
    provider: "linear" | "github";
    kind: "linear_project" | "linear_team" | "github_repo";
    external_id: string;
    external_key?: string;
    name: string;
    url?: string;
    project_id?: string;
    project_name?: string;
  }) => Promise<any>;
  updateIssueSyncSource: (
    id: string,
    fields: {
      status?: "active" | "paused";
      delegate_label?: string;
      delegate_assignee?: string;
      auto_spawn?: boolean;
      push_new_tasks?: boolean;
    },
  ) => void;
  removeIssueSyncSource: (id: string) => void;
  removePermissionRule: (
    ruleId: string,
    rule?: {
      project: string;
      scope: string;
      permission: string;
      pattern: string;
      action: "allow" | "deny";
    },
  ) => void;
  addPermissionRule: (rule: {
    project: string;
    scope: string;
    permission: string;
    pattern: string;
    action: "allow" | "deny";
    label: string;
  }) => void;
  upsertAgentDefinition: (
    fields: Partial<AgentDefinitionSpec> & {
      name: string;
      description: string;
      _id?: string;
    },
  ) => Promise<any>;
  removeAgentDefinition: (id: string) => void;
  upsertAgentChain: (
    fields: Partial<AgentChainSpec> & {
      name: string;
      description: string;
      _id?: string;
    },
  ) => Promise<any>;
  removeAgentChain: (id: string) => void;
  updateSecretMeta: (
    id: string,
    fields: { name?: string; note?: string; env?: string[]; sites?: string[] },
  ) => void;
  removeSecret: (id: string, only?: "requested") => void;
  setSecretAskFirst: (id: string, askFirst: boolean, grant?: string) => void;
  stageSecret: (row: SecretMeta, hold?: readonly (keyof SecretMeta)[]) => void;
  stageSecretHistory: (key: string, rows: unknown[] | undefined) => void;
  settleSecretStub: (stubId: string, shortId: string | null) => void;
  setDefaultModel: (agentClient: string, model: string | null) => void;
  updateNotificationSettings: (patch: {
    notifications_enabled?: boolean;
    notification_preferences?: Record<string, any>;
    muted_members?: string[];
    machine_wide_presence?: boolean;
  }) => void;
  setAgentPermissionModes: (modes: {
    claude?: string;
    codex?: string;
    gemini?: string;
    muse?: string;
  }) => void;
  setClaudeBackend: (backend: "sdk" | "tmux") => void;
  setAgentDefaultParams: (
    agent: string,
    params: Record<string, string>,
  ) => void;
  setPinnedAgents: (agents: string[]) => void;
};

export type SettingsSlice = SettingsSliceState & SettingsSliceActions;

function upsertAgentLibraryRow(
  draft: SettingsDraft,
  key: "agentDefinitions" | "agentChains",
  prefix: string,
  fields: any,
): { client_key: string; id?: string } {
  const now = Date.now();
  const { _id, ...rest } = fields;
  if (_id && draft[key][_id]) {
    Object.assign(draft[key][_id], rest, { updated_at: now });
    return {
      client_key: draft[key][_id].client_key ?? `${prefix}_${_id}`,
      id: _id,
    };
  }
  const client_key = `${prefix}_${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const teamId = draft.clientState.ui?.active_team_id;
  const userId = draft.currentUser?._id ? String(draft.currentUser._id) : null;
  draft[key][client_key] = {
    _id: client_key,
    short_id: `${prefix}-${now.toString(36)}`,
    client_key,
    team_id: teamId,
    workspace: activeWorkspaceKey(teamId, userId) ?? undefined,
    user_id: userId ?? undefined,
    created_at: now,
    updated_at: now,
    ...rest,
  };
  return { client_key };
}

function patchMyProfileInDraft(draft: SettingsDraft, patch: MyProfilePatch) {
  const meId = String(draft.currentUser?._id ?? "");
  if (!meId) return;
  Object.assign(draft.currentUser, patch);
  const me = (draft.teamMembers as any[]).find(
    (m) => m && String(m._id) === meId,
  );
  if (me) Object.assign(me, patch);
}

export function createSettingsSlice(): SettingsSlice {
  return {
    capabilityState: {},
    capabilityBindings: {},
    currentUser: null,
    userSkills: undefined,

    setCapabilityBinding: action(function (
      this: SettingsDraft,
      opts: {
        capability_slug: string;
        scope_kind: string;
        scope_key?: string;
        enabled: boolean;
        team_id?: string;
        client_key?: string;
      },
    ) {
      const scopeKey = opts.scope_key ?? "";
      const existing = Object.values(this.capabilityBindings).find(
        (b) =>
          b.capability_slug === opts.capability_slug &&
          b.scope_kind === opts.scope_kind &&
          (b.scope_key ?? "") === scopeKey,
      );
      if (existing) {
        existing.enabled = opts.enabled;
        existing.updated_at = Date.now();
        return;
      }
      const clientKey =
        opts.client_key ??
        `cb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      opts.client_key = clientKey;
      this.capabilityBindings[clientKey] = {
        _id: clientKey,
        capability_slug: opts.capability_slug,
        scope_kind: opts.scope_kind,
        scope_key: scopeKey,
        enabled: opts.enabled,
        team_id: opts.team_id,
        client_key: clientKey,
        created_by: "user",
        updated_at: Date.now(),
      };
    }),

    shareToKit: action(function (
      this: SettingsDraft,
      opts: {
        kind: string;
        name: string;
        description?: string;
        device_id: string;
        workspace: string;
        team_id?: string;
        owner_id: string;
        client_key?: string;
      },
    ) {
      const slug = formatCapabilitySlug({
        source: "authored",
        segments: [opts.owner_id, opts.kind, opts.name],
      });
      if (!slug) return;
      const items = (this.teamKitItems ??= {});
      if (
        Object.values(items).some((r: any) => r?.slug === slug && !r.removed_at)
      )
        return;
      const clientKey =
        opts.client_key ??
        `tk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      opts.client_key = clientKey;
      items[clientKey] = {
        _id: clientKey,
        slug,
        kind: opts.kind,
        name: opts.name,
        description: opts.description,
        workspace: opts.workspace,
        team_id: opts.team_id,
        author_user_id: this.currentUser?._id
          ? String(this.currentUser._id)
          : undefined,
        publishing: true,
        client_key: clientKey,
        updated_at: Date.now(),
      };
    }),

    removeKitItem: action(function (this: SettingsDraft, itemId: string) {
      const row = (this.teamKitItems ?? {})[itemId];
      if (row) {
        row.removed_at = Date.now();
        row.updated_at = Date.now();
        for (const b of Object.values(this.capabilityBindings) as any[]) {
          if (b.capability_slug === row.slug && b.enabled) b.enabled = false;
        }
      }
    }),

    grantKitConsent: action(function (
      this: SettingsDraft,
      _opts: { device_id: string; slug: string; hash: string },
    ) {}),

    adoptKitItem: action(function (
      this: SettingsDraft,
      _opts: { device_id: string; slug: string; hash: string },
    ) {}),

    setMyStatus: action(function (
      this: SettingsDraft,
      status: "available" | "busy" | "away",
    ) {
      patchMyProfileInDraft(this, { status });
    }),

    updateMyProfile: action(function (
      this: SettingsDraft,
      patch: MyProfilePatch,
    ) {
      patchMyProfileInDraft(this, patch);
    }),

    setWeeklyCardEnabled: action(function (
      this: SettingsDraft,
      enabled: boolean,
    ) {
      if (this.currentUser)
        (this.currentUser as any).weekly_card_enabled = enabled || undefined;
    }),

    setWeeklyCardOptions: action(function (
      this: SettingsDraft,
      cardId: string,
      opts: { show_projects?: boolean; show_tokens?: boolean },
    ) {
      const card = this.weeklyCards?.[cardId];
      if (card && !card.share_token) Object.assign(card, opts);
    }),

    setWalkiePref: action(function (this: SettingsDraft, pref: "team" | "off") {
      if (this.currentUser) (this.currentUser as any).walkie_pref = pref;
    }),

    adoptTimezone: action(function (this: SettingsDraft, timezone: string) {
      if (this.currentUser && !(this.currentUser as any).timezone)
        (this.currentUser as any).timezone = timezone;
    }),

    setCloudSessionSync: action(function (
      this: SettingsDraft,
      source: CloudSessionSource,
      enabled: boolean,
    ) {
      if (this.currentUser)
        (this.currentUser as any)[CLOUD_SESSION_SOURCES[source].field] =
          enabled;
    }),

    syncFolder: action(function (this: SettingsDraft, folder: string) {
      const u = this.currentUser as any;
      if (!u) return;
      const plan = planSyncChange(
        {
          sync_mode: u.sync_mode ?? "all",
          sync_projects: u.sync_projects ?? [],
          sync_excluded: u.sync_excluded ?? [],
        },
        { sync: [folder] },
      );
      if (plan.next) Object.assign(u, plan.next);
    }),

    snoozeWalkie: action(function (this: SettingsDraft, until: number) {
      if (this.currentUser)
        (this.currentUser as any).walkie_snoozed_until = until;
      return until;
    }),

    markNotificationRead: action(function (this: SettingsDraft, id: string) {
      const n = this.notifications[id] as any;
      if (n && !n.read) n.read = true;
    }),

    markAllNotificationsRead: action(function (this: SettingsDraft) {
      for (const n of Object.values(this.notifications) as any[]) {
        if (!n.read) n.read = true;
      }
    }),

    addIssueSyncSource: asyncAction(function (this: SettingsDraft, opts: any) {
      const stubId = `temp_iss_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      const teamId = this.clientState.ui?.active_team_id;
      const userId = this.currentUser?._id
        ? String(this.currentUser._id)
        : null;
      (this.issueSyncSources as any)[stubId] = {
        _id: stubId,
        provider: opts.provider,
        kind: opts.kind,
        external_id: opts.external_id,
        external_key: opts.external_key,
        name: opts.name,
        url: opts.url,
        project_id: opts.project_id,
        project_name: opts.project_name ?? opts.name,
        team_id: teamId,
        workspace: activeWorkspaceKey(teamId, userId) ?? undefined,
        status: "active",
        auto_spawn: false,
        push_new_tasks: false,
        delegate_label: "agent",
        created_at: Date.now(),
        updated_at: Date.now(),
      };
    }),

    updateIssueSyncSource: action(function (
      this: SettingsDraft,
      id: string,
      fields: Record<string, any>,
    ) {
      const source = (this.issueSyncSources as any)[id];
      if (source) Object.assign(source, fields, { updated_at: Date.now() });
    }),

    removeIssueSyncSource: action(function (this: SettingsDraft, id: string) {
      delete (this.issueSyncSources as any)[id];
    }),

    removePermissionRule: action(function (
      this: SettingsDraft,
      ruleId: string,
      _rule?: {
        project: string;
        scope: string;
        permission: string;
        pattern: string;
        action: "allow" | "deny";
      },
    ) {
      delete (this.permissionRules as any)[ruleId];
    }),

    addPermissionRule: action(function (
      this: SettingsDraft,
      rule: {
        project: string;
        scope: string;
        permission: string;
        pattern: string;
        action: "allow" | "deny";
        label: string;
      },
    ) {
      const stubId = `temp_rule_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      (this.permissionRules as any)[stubId] = {
        _id: stubId,
        ...rule,
        rule_key: permissionRuleKey(rule),
        created_at: Date.now(),
      };
    }),

    upsertAgentDefinition: asyncAction(function (
      this: SettingsDraft,
      fields: any,
    ) {
      return upsertAgentLibraryRow(this, "agentDefinitions", "ad", fields);
    }),

    removeAgentDefinition: action(function (this: SettingsDraft, id: string) {
      delete (this.agentDefinitions as any)[id];
    }),

    upsertAgentChain: asyncAction(function (this: SettingsDraft, fields: any) {
      return upsertAgentLibraryRow(this, "agentChains", "ac", fields);
    }),

    removeAgentChain: action(function (this: SettingsDraft, id: string) {
      delete (this.agentChains as any)[id];
    }),

    updateSecretMeta: action(function (
      this: SettingsDraft,
      id: string,
      fields: SecretMetaEdit,
    ) {
      const row = (this.secrets as any)[id];
      if (!row) return;
      Object.assign(row, cleanSecretEdit(fields));
    }),

    removeSecret: action(function (
      this: SettingsDraft,
      id: string,
      _only?: "requested",
    ) {
      delete (this.secrets as any)[id];
    }),

    setSecretAskFirst: action(function (
      this: SettingsDraft,
      id: string,
      askFirst: boolean,
      _grant?: string,
    ) {
      const row = (this.secrets as any)[id];
      if (!row) return;
      row.ask_first = askFirst;
    }),

    stageSecret: sync(function (
      this: SettingsDraft,
      row: SecretMeta,
      hold: readonly (keyof SecretMeta)[] = [],
    ) {
      (this.secrets as any)[row._id] = row;
      const ts = Date.now();
      for (const field of hold)
        this.pending[`secrets:${row._id}:${field}`] = {
          type: "field",
          value: row[field],
          ts,
        } as PendingEntry;
    }),

    stageSecretHistory: sync(function (
      this: SettingsDraft,
      key: string,
      rows: unknown[] | undefined,
    ) {
      const history = this.secretHistory as any;
      if (rows) history[key] = { _id: key, rows };
      else delete history[key];
    }),

    settleSecretStub: sync(function (
      this: SettingsDraft,
      stubId: string,
      shortId: string | null,
    ) {
      const rows = this.secrets as any;
      if (!rows[stubId]) return;
      if (
        !shortId ||
        Object.values(rows).some(
          (r: any) => r._id !== stubId && r.short_id === shortId,
        )
      )
        delete rows[stubId];
      else rows[stubId].short_id = shortId;
    }),

    setDefaultModel: action(function (
      this: SettingsDraft,
      agentClient: string,
      model: string | null,
    ) {
      if (!this.currentUser) return;
      const next: Record<string, string> = {
        ...((this.currentUser as any).default_models ?? {}),
      };
      if (model === null) delete next[agentClient];
      else next[agentClient] = model;
      (this.currentUser as any).default_models = next;
    }),

    updateNotificationSettings: action(function (
      this: SettingsDraft,
      patch: Record<string, any>,
    ) {
      if (!this.currentUser) return;
      mergeNotificationSettingsPatch(this.currentUser as any, patch);
    }),

    setAgentPermissionModes: action(function (
      this: SettingsDraft,
      modes: Record<string, any>,
    ) {
      if (!this.currentUser) return;
      (this.currentUser as any).agent_permission_modes = { ...modes };
    }),

    setClaudeBackend: action(function (
      this: SettingsDraft,
      backend: "sdk" | "tmux",
    ) {
      if (!this.currentUser) return;
      (this.currentUser as any).claude_backend = backend;
    }),

    setAgentDefaultParams: action(function (
      this: SettingsDraft,
      agent: string,
      params: Record<string, string>,
    ) {
      if (!this.currentUser) return;
      (this.currentUser as any).agent_default_params = {
        ...((this.currentUser as any).agent_default_params ?? {}),
        [agent]: params,
      };
    }),

    setPinnedAgents: action(function (this: SettingsDraft, agents: string[]) {
      if (!this.currentUser) return;
      (this.currentUser as any).pinned_agents = [...agents];
      (this.currentUser as any).pinned_agents_known = pinnableAgentIds();
    }),
  } as unknown as SettingsSlice;
}
