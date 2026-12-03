import type { KeyBindingOverride } from "@codecast/keyboard/keyBindings";
import type {
  SessionMapLayout,
  SessionMapView,
} from "../../components/sessionMap/sessionMapModel";
import { getStoreRuntime } from "../store-runtime";
import type {
  ClientDismissed,
  ClientLayouts,
  ClientTips,
  DecisionViewPrefs,
  DocViewPrefs,
  InboxViewMode,
  PlanViewPrefs,
  SavedView,
  TaskViewPrefs,
} from "../clientPrefsTypes";
import { action, sync } from "../mutativeMiddleware";
import type { PersistedWorkspace } from "../workspace";
import type { AppTab } from "./tabs-slice";
import { readCriticalUiPrefs, writeCriticalUiPrefs } from "./workspace-slice";

export type ClientUI = {
  theme?: "light" | "dark";
  session_canvas?: Record<
    string,
    { pin: string | null; at: number; closed?: true }
  >;
  sheet_filters?: Record<string, unknown>;
  key_bindings?: KeyBindingOverride[];
  default_agent?: string | null;
  default_device?: string | null;
  default_project?: string | null;
  last_picked_agent?: string;
  visual_style?: "classic" | "minimal";
  modern_style?: boolean;
  modern_focused?: boolean;
  mobile_modern_style?: boolean | null;
  mobile_text_size?: "small" | "medium" | "large";
  sidebar_collapsed?: boolean;
  nav_sections?: Record<string, boolean>;
  mods_installed?: string[];
  zen_mode?: boolean;
  sticky_headers_disabled?: boolean;
  diff_panel_open?: boolean;
  file_diff_view_mode?: "unified" | "split";
  pr_viewed_files?: Record<string, string[]>;
  diff_base?: Record<
    string,
    "session" | "branch" | "commit" | "turn" | "review"
  >;
  diff_seen_files?: Record<
    string,
    Record<
      string,
      string | { h: string; at?: string; prev?: { h: string; at?: string } }
    >
  >;
  pr_note_mode?: "review" | "now";
  pr_merge_method?: "squash" | "merge" | "rebase";
  pr_delete_branch?: boolean;
  pr_last_seen?: Record<string, number>;
  workspace_seen_at?: Record<string, number>;
  setup_done_at?: number;
  agent_features_pending?: { slugs: string[]; at: number } | null;
  active_team_id?: string;
  inbox_shortcuts_hidden?: boolean;
  triage_bar_compact?: boolean;
  sounds_enabled?: boolean;
  chat_sounds_enabled?: boolean;
  session_sounds_enabled?: boolean;
  call_sounds_enabled?: boolean;
  walkie_sounds_enabled?: boolean;
  ui_sounds_enabled?: boolean;
  sound_volume?: number;
  chat_snooze_until?: number;
  task_view?: TaskViewPrefs;
  doc_view?: DocViewPrefs;
  plan_view?: PlanViewPrefs;
  decision_view?: DecisionViewPrefs;
  saved_views?: SavedView[];
  show_subagents?: boolean;
  show_triggers?: boolean;
  card_bars?: "strip" | "full" | "hidden";
  last_picked_device_id?: string;
  cloud_start_from?: "checkout" | "origin_main";
  trigger_prompt_height?: number;
  doc_drafting?: boolean;
  inbox_show_old?: boolean;
  inbox_stale_prompt_snoozed_at?: number;
  inbox_scope?: "mine" | "team";
  rail_everything?: boolean;
  hosted_esc_hint_seen?: boolean;
  show_model_badge?: boolean;
  show_branch_pill?: boolean;
  show_agent_icon?: boolean;
  show_device_icon?: boolean;
  personify_sessions?: boolean;
  show_characters?: boolean;
  quote_drafts?: boolean;
  comments_from_review?: boolean;
  comments_enabled?: boolean;
  composer_suggestions?: boolean;
  walkie_hold_seen?: boolean;
  org_nux_seen?: boolean;
  org_intro_seen?: boolean;
  org_upsell_seen?: boolean;
  theme_intro_seen?: boolean;
  org_review_run?: {
    since: number;
    session_id: string | null;
    workspace: string;
  } | null;
  expectations_drafts?: Record<
    string,
    { since: number; session_id?: string | null; via: "routine" | "session" }
  >;
  org_expanded?: string[];
  org_view?: "people" | "everything" | "goals" | "read" | "map";
  org_expand_all?: boolean;
  org_placed?: Record<string, Record<string, { x: number; y: number }>>;
  org_panel?: "closed";
  session_map?: SessionMapLayout;
  session_map_view?: SessionMapView;
  people_view?: "wall" | "list";
  float_face_size?: number;
  call_mic_rank?: string[];
  call_speaker_rank?: string[];
  call_camera_rank?: string[];
  call_mic_device_id?: string;
  call_camera_device_id?: string;
  call_speaker_device_id?: string;
  call_camera_on?: boolean;
  call_mic_on?: boolean;
  call_mic_auto_open?: boolean;
  call_device_check?: boolean;
  confirm_stop_subagents?: boolean;
  thread_state_collapsed?: boolean;
  decision_dock_collapsed?: boolean;
  calls_list_open?: boolean;
  pages_view?: "grid" | "timeline";
  pages_sort?: "updated" | "published" | "views" | "title";
  inbox_flat_view?: boolean;
  inbox_view_mode?: InboxViewMode;
  inbox_manual_order?: Record<string, number>;
  schedules_seen_at?: number;
  sidebar_pins?: Array<{
    kind: "project" | "view" | "channel";
    id: string;
    label: string;
  }>;
  header_pins?: Array<{ kind: "role" | "session"; id: string }>;
  threads_include_sessions?: boolean;
  workspace?: PersistedWorkspace;
  simple_view?: boolean;
  user_bubble_color?: string;
  color_theme?: string;
  show_session_context?: boolean;
  inbox_compact?: boolean;
  auto_open_browser_panes?: boolean;
  inbox_image_thumbs?: boolean;
  inbox_home?: "board" | "feed";
  ops_snoozes?: Record<
    string,
    { until: number | null; state: string; volume: number; at: number }
  >;
  ops_seen_at?: number;
};

export type ClientState = {
  current_conversation_id?: string;
  dismissed_ids?: string[];
  ui?: ClientUI;
  layouts?: ClientLayouts;
  dismissed?: ClientDismissed;
  tips?: ClientTips;
  drafts?: Record<string, Record<string, any> | null>;
  tabs?: AppTab[];
  activeTabId?: string;
  sidebar_collapsed?: boolean;
  zen_mode?: boolean;
  layout?: { sidebar: number; main: number };
};

export type ClientStateDraft = {
  clientState: ClientState;
  tabs: AppTab[];
  activeTabId: string | null;
  drafts: Record<string, Record<string, any>>;
};

export type ClientStateSliceState = {
  clientState: ClientState;
  clientStateInitialized: boolean;
};

export type ClientStateSliceActions = {
  updateClientUI: (partial: Partial<ClientUI>) => void;
  updateClientLayout: (key: keyof ClientLayouts, value: any) => void;
  updateClientDismissed: (key: keyof ClientDismissed, value: any) => void;
  _applyClientTips: (partial: Partial<ClientTips>) => void;
  updateClientTips: (partial: Partial<ClientTips>) => void;
  persistClientTips: (partial: Partial<ClientTips>) => void;
};

export type ClientStateSlice = ClientStateSliceState & ClientStateSliceActions;

const FOLLOWED_UI_KEYS = new Set<string>();

export function followServerUiKey(key: string): void {
  FOLLOWED_UI_KEYS.add(key);
}

export function mergeStampedBagLww(
  local: any,
  server: any,
  initialized: boolean,
): any {
  if (!initialized || local == null) return server;
  if (server == null) return local;
  const out: Record<string, any> = {};
  const keys = new Set([...Object.keys(server), ...Object.keys(local)]);
  for (const k of keys) {
    if (k.endsWith(":ts")) continue;
    const lts = typeof local[`${k}:ts`] === "number" ? local[`${k}:ts`] : 0;
    const sts = typeof server[`${k}:ts`] === "number" ? server[`${k}:ts`] : 0;
    const src =
      FOLLOWED_UI_KEYS.has(k) && k in server
        ? server
        : sts > lts
          ? server
          : lts > sts
            ? local
            : k in local
              ? local
              : server;
    if (src[k] !== undefined) out[k] = src[k];
    const ts = src === server ? sts : lts;
    if (ts) out[`${k}:ts`] = ts;
  }
  return out;
}

export const PER_DEVICE_UI_KEYS = new Set([
  "visual_style",
  "modern_style",
  "mobile_modern_style",
  "mobile_text_size",
  "sidebar_collapsed",
  "zen_mode",
  "nav_sections",
  "workspace",
  "sticky_headers_disabled",
  "diff_panel_open",
  "trigger_prompt_height",
  "thread_state_collapsed",
  "decision_dock_collapsed",
  "calls_list_open",
  "people_view",
  "float_face_size",
  "call_mic_device_id",
  "call_camera_device_id",
  "call_speaker_device_id",
]);

export function isStampedUiKey(key: string): boolean {
  return !key.endsWith(":ts") && !PER_DEVICE_UI_KEYS.has(key);
}

export function resolveVisualStyle(
  ui: { visual_style?: "classic" | "minimal" } | undefined,
): "classic" | "minimal" {
  return ui?.visual_style === "minimal" ? "minimal" : "classic";
}

export function resolveSimpleView(
  ui:
    | { simple_view?: boolean; visual_style?: "classic" | "minimal" }
    | undefined,
): boolean {
  return resolveVisualStyle(ui) === "minimal" || ui?.simple_view !== false;
}

export function resolveInboxCompact(
  ui:
    | { inbox_compact?: boolean; visual_style?: "classic" | "minimal" }
    | undefined,
): boolean {
  return ui?.inbox_compact ?? resolveVisualStyle(ui) === "minimal";
}

export function resolveInboxViewMode(
  ui:
    | { inbox_view_mode?: InboxViewMode; inbox_flat_view?: boolean }
    | undefined,
): InboxViewMode {
  return ui?.inbox_view_mode ?? (ui?.inbox_flat_view ? "time" : "grouped");
}

export function resolveShowOld(
  ui: { inbox_show_old?: boolean } | undefined,
): boolean {
  return ui?.inbox_show_old ?? true;
}

export function resolveShowSubagents(
  ui: { show_subagents?: boolean } | undefined,
): boolean {
  return ui?.show_subagents ?? false;
}

export function resolveCloudStartFrom(
  ui: { cloud_start_from?: "checkout" | "origin_main" } | undefined,
): "checkout" | "origin_main" {
  return ui?.cloud_start_from === "origin_main" ? "origin_main" : "checkout";
}

export function resolveInboxHome(
  ui: { inbox_home?: "board" | "feed" } | undefined,
): "board" | "feed" {
  return ui?.inbox_home ?? "board";
}

export const CLIENT_STATE_SYNC_OPTS = {
  clientState: {
    kind: "singleton" as const,
    merge: {
      ui: mergeStampedBagLww,
      layouts: "local_wins" as const,
      dismissed: mergeStampedBagLww,
      drafts: "local_wins" as const,
      tabs: "deep_merge" as const,
      activeTabId: "deep_merge" as const,
      tips: {
        seen: "set_union" as const,
        dismissed: "set_union" as const,
        completed: "set_union" as const,
        level: "local_wins" as const,
        _inlineSuppressed: "local_wins" as const,
      },
    },
    transform(
      draft: ClientStateDraft,
      result: any,
      incoming: any,
      initialized: boolean,
    ) {
      if (!incoming.ui) {
        const compat = {
          sidebar_collapsed: incoming.sidebar_collapsed,
          zen_mode: incoming.zen_mode,
        };
        result.ui = result.ui ? { ...compat, ...result.ui } : compat;
      }
      if (!incoming.layouts && incoming.layout) {
        result.layouts = {
          ...(result.layouts || {}),
          dashboard: incoming.layout,
        };
      }
      if (
        incoming.tabs &&
        Array.isArray(incoming.tabs) &&
        draft.tabs.length === 0
      ) {
        draft.tabs = getStoreRuntime().healTabPaths(incoming.tabs);
      }
      if (incoming.activeTabId && !draft.activeTabId) {
        draft.activeTabId = incoming.activeTabId;
      }
      if (!initialized) {
        if (incoming.drafts) {
          for (const [k, v] of Object.entries(incoming.drafts)) {
            if (v && typeof v === "object" && !draft.drafts[k]) {
              draft.drafts[k] = v as Record<string, any>;
            }
          }
        }
      }
    },
  },
};

export function createClientStateSlice(
  get: () => ClientStateSliceActions,
): ClientStateSlice {
  return {
    clientState: { ui: readCriticalUiPrefs() as ClientUI },
    clientStateInitialized: false,

    updateClientUI: action(function (
      this: ClientStateDraft,
      partial: Partial<ClientUI>,
    ) {
      const stamped: Record<string, any> = { ...partial };
      const now = Date.now();
      for (const k of Object.keys(partial)) {
        if (isStampedUiKey(k) && stamped[`${k}:ts`] === undefined)
          stamped[`${k}:ts`] = now;
      }
      if (!this.clientState.ui) this.clientState.ui = {} as ClientUI;
      Object.assign(this.clientState.ui, stamped);
      writeCriticalUiPrefs(stamped);
      return stamped;
    }) as unknown as ClientStateSliceActions["updateClientUI"],

    updateClientLayout: action(function (
      this: ClientStateDraft,
      key: string,
      value: any,
    ) {
      if (!this.clientState.layouts) this.clientState.layouts = {};
      (this.clientState.layouts as any)[key] = value;
    }) as ClientStateSliceActions["updateClientLayout"],

    updateClientDismissed: action(function (
      this: ClientStateDraft,
      key: string,
      value: any,
    ) {
      if (!this.clientState.dismissed) this.clientState.dismissed = {};
      const bag = this.clientState.dismissed as Record<string, any>;
      bag[key] = value;
      bag[`${key}:ts`] = Date.now();
    }) as ClientStateSliceActions["updateClientDismissed"],

    _applyClientTips: sync(function (
      this: ClientStateDraft,
      partial: Partial<ClientTips>,
    ) {
      if (!this.clientState.tips) this.clientState.tips = {} as ClientTips;
      const tips = this.clientState.tips;
      if (partial.seen) tips.seen = partial.seen;
      if (partial.dismissed) tips.dismissed = partial.dismissed;
      if (partial.completed) tips.completed = partial.completed;
      if (partial.level !== undefined) tips.level = partial.level;
      if (partial._inlineSuppressed !== undefined)
        tips._inlineSuppressed = partial._inlineSuppressed;
    }),

    updateClientTips: (partial: Partial<ClientTips>) => {
      get()._applyClientTips(partial);
      const serverPartial = { ...partial };
      delete serverPartial._inlineSuppressed;
      if (Object.keys(serverPartial).length > 0) {
        get().persistClientTips(serverPartial);
      }
    },

    persistClientTips: action(function (_partial: Partial<ClientTips>) {}),
  };
}
