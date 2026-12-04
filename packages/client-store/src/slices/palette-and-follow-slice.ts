import type {
  InboxStoreState,
  CreateModalKind,
  CurrentConversationContext,
} from "../inbox-store";
import type { PalettePick } from "../palette-pick-types";
import {
  followersSig,
  sameViewAnchor,
  type FollowerRow,
  type ViewAnchor,
} from "@codecast/sessions/follow-view";
import { broadcastGesture } from "../gesture-bridge";
import { bridgeUserId } from "../inbox/utils/viewer-id";
import { action } from "../mutative-middleware";

export type PaletteAndFollowDraft = Pick<
  InboxStoreState,
  | "cloudSessionMode"
  | "cloudSharedCheckout"
  | "currentConversation"
  | "isolatedWorktreeMode"
>;

export type PaletteAndFollowSliceState = {
  palette: {
    open: boolean;
    targets: any[];
    targetType:
      | "task"
      | "doc"
      | "plan"
      | "session"
      | "project"
      | "trigger"
      | "decision"
      | null;
    initialMode: string;
    initialQuery?: string;
    pick?: PalettePick;
  };
  followLeaderId: string | null;
  followBlocked: boolean;
  followedBy: FollowerRow[];
  viewAnchor: ViewAnchor | null;
  createModal: CreateModalKind | null;
  createModalDefaults: {
    project_id?: string;
    plan_id?: string;
  } | null;
  currentConversation: CurrentConversationContext;
  isolatedWorktreeMode: boolean;
  cloudSessionMode: boolean;
  cloudSharedCheckout: boolean;
};

export type PaletteAndFollowSliceActions = {
  openPalette: (opts?: {
    targets?: any[];
    targetType?:
      | "task"
      | "doc"
      | "plan"
      | "session"
      | "project"
      | "trigger"
      | "decision";
    mode?: string;
    initialQuery?: string;
    pick?: PalettePick;
  }) => void;
  openSessionRename: (session: any) => void;
  closePalette: () => void;
  togglePalette: () => void;
  setFollowLeader: (
    id: string | null,
    opts?: {
      fromBridge?: boolean;
    },
  ) => void;
  setFollowBlocked: (blocked: boolean) => void;
  setFollowedBy: (rows: FollowerRow[]) => void;
  setViewAnchor: (anchor: ViewAnchor | null) => void;
  openCreateModal: (
    type: CreateModalKind,
    defaults?: {
      project_id?: string;
      plan_id?: string;
    },
  ) => void;
  closeCreateModal: () => void;
  setCurrentConversation: (ctx: CurrentConversationContext) => void;
  setIsolatedWorktreeMode: (val: boolean) => void;
  setCloudSessionMode: (val: boolean) => void;
  setCloudSharedCheckout: (val: boolean) => void;
  setCloudStartFrom: (val: "checkout" | "origin_main") => void;
  clearCurrentConversation: () => void;
};

export type PaletteAndFollowSlice = PaletteAndFollowSliceState &
  PaletteAndFollowSliceActions;

export function createPaletteAndFollowSlice(
  set: any,
  get: () => InboxStoreState,
): PaletteAndFollowSlice {
  return {
    palette: {
      open: false,
      targets: [],
      targetType: null,
      initialMode: "root",
    },
    openPalette: (opts?: {
      targets?: any[];
      targetType?:
        | "task"
        | "doc"
        | "plan"
        | "session"
        | "project"
        | "trigger"
        | "decision";
      mode?: string;
      initialQuery?: string;
      pick?: PalettePick;
    }) => {
      set({
        palette: {
          open: true,
          targets: opts?.targets || [],
          targetType: opts?.targetType || null,
          initialMode: opts?.mode || "root",
          initialQuery: opts?.initialQuery,
          pick: opts?.pick,
        },
      });
    },
    openSessionRename: (session: any) => {
      get().openPalette({
        targets: [session],
        targetType: "session",
        mode: "rename",
      });
    },
    closePalette: () => {
      set({
        palette: {
          open: false,
          targets: [],
          targetType: null,
          initialMode: "root",
        },
      });
    },
    togglePalette: () => {
      const { palette } = get();
      if (palette.open) {
        set({
          palette: {
            open: false,
            targets: [],
            targetType: null,
            initialMode: "root",
          },
        });
      } else {
        set({
          palette: {
            open: true,
            targets: [],
            targetType: null,
            initialMode: "root",
          },
        });
      }
    },
    followLeaderId: null,
    followBlocked: false,
    followedBy: [],
    viewAnchor: null,
    setFollowLeader: (
      id: string | null,
      opts?: {
        fromBridge?: boolean;
      },
    ) => {
      const s = get();
      if (s.followLeaderId === id && !s.followBlocked) return;
      set({ followLeaderId: id, followBlocked: false });
      if (!opts?.fromBridge)
        broadcastGesture(
          { kind: "follow", leaderId: id, ts: Date.now() },
          bridgeUserId(s),
        );
    },
    setFollowBlocked: (blocked: boolean) => {
      if (get().followBlocked === blocked) return;
      set({ followBlocked: blocked });
    },
    setFollowedBy: (rows: FollowerRow[]) => {
      if (followersSig(get().followedBy) === followersSig(rows)) return;
      set({ followedBy: rows });
    },
    setViewAnchor: (anchor: ViewAnchor | null) => {
      if (sameViewAnchor(get().viewAnchor, anchor)) return;
      set({ viewAnchor: anchor });
    },
    createModal: null,
    createModalDefaults: null,
    openCreateModal: (
      type: CreateModalKind,
      defaults?: {
        project_id?: string;
        plan_id?: string;
      },
    ) => set({ createModal: type, createModalDefaults: defaults ?? null }),
    closeCreateModal: () =>
      set({ createModal: null, createModalDefaults: null }),
    currentConversation: {},
    isolatedWorktreeMode: false,
    cloudSessionMode: false,
    cloudSharedCheckout: false,
    setCurrentConversation: action(function (
      this: PaletteAndFollowDraft,
      ctx: CurrentConversationContext,
    ) {
      this.currentConversation = ctx;
    }),
    setIsolatedWorktreeMode: action(function (
      this: PaletteAndFollowDraft,
      val: boolean,
    ) {
      this.isolatedWorktreeMode = val;
    }),
    setCloudSessionMode: action(function (
      this: PaletteAndFollowDraft,
      val: boolean,
    ) {
      this.cloudSessionMode = val;
      this.cloudSharedCheckout = false;
    }),
    setCloudSharedCheckout: action(function (
      this: PaletteAndFollowDraft,
      val: boolean,
    ) {
      this.cloudSharedCheckout = val;
    }),
    setCloudStartFrom: (val: "checkout" | "origin_main") =>
      get().updateClientUI({ cloud_start_from: val }),
    clearCurrentConversation: action(function (this: PaletteAndFollowDraft) {
      this.currentConversation = {};
    }),
  };
}
