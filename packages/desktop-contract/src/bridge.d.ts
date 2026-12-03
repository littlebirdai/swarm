import type {
  CallSize,
  CallWindowSizeRequest,
  VoiceWindowShape,
} from "@codecast/desktop-contract/call-window-policy";
import type { MeetingDetectMode } from "@codecast/desktop-contract/meeting-detector";

export type NotifyNativeData = {
  conversationId?: string;
  route?: string;
  key?: string;
  kind?: string;
  force?: boolean;
};

export type DesktopWindowState = {
  active: string | null;
  open: Array<{ id: string | null; path: string }>;
  inCall: boolean;
};

export type DesktopWindowRole = {
  leader: boolean;
  appFocused: boolean;
  anyInCall: boolean;
  peopleWindow: boolean;
  callPanel: boolean;
  voiceWindow: boolean;
  facesOverlay: boolean;
  peopleWall: boolean;
  apps: Partial<Record<string, boolean>> | null;
  app: string | null;
  shown: boolean | null;
  spare?: boolean;
};

export type DesktopShortcutConfig = {
  shortcuts: Record<string, string>;
  defaults: Record<string, string> | null;
  issues: Record<string, string>;
};

export type DaemonSetupState = {
  supported: boolean;
  installed: boolean;
  linked: boolean;
  authFailed?: boolean;
  removedBy?: string;
  running: boolean;
};

export type VoiceOpenPayload = {
  room: string;
  mic: boolean;
  camera: boolean;
  scribe: boolean;
  ring: boolean;
  size: CallWindowSizeRequest | null;
};

export type VoiceGuestMedia = { identity: string; muted: boolean };

export type VoiceMirror = {
  walkie: unknown;
  call: {
    roomKey: string | null;
    phase: string;
    muted: boolean;
    micDenied: boolean;
    camera: boolean;
    speaking: string[];
    cameras?: string[];
    guests?: VoiceGuestMedia[];
  };
};

export type DesktopDisplaySource = {
  id: string;
  name: string;
  kind: "screen" | "window";
  thumbnail: string;
  appIcon?: string;
};

export type ShellProcessGone = {
  process: string;
  reason: string;
  exit_code: number;
  window: string;
  visible: boolean;
};

export type MeetingOffer = {
  app: string;
  name: string;
  decision: "ask" | "auto";
  at: number;
};

export type MeetingDetectConfig = {
  mode: MeetingDetectMode;
  never: string[];
  apps: Array<{ id: string; name: string }>;
  supported: boolean;
};

export type DesktopMenuKeysPayload = {
  keys: Partial<Record<string, string[]>>;
  claimed: string[];
};

export interface CodecastDesktopBridge {
  getVersion: () => Promise<string>;
  setBadgeCount: (count: number) => Promise<void>;
  onDeepLink: (cb: (url: string) => void) => void;
  onUpdateStatus: (
    cb: (status: {
      status: string;
      version?: string;
      percent?: number;
    }) => void,
  ) => void;
  restartForUpdate: () => Promise<void>;
  checkForUpdate: (opts?: { manual?: boolean }) => Promise<void>;
  showNotification: (
    title: string,
    body: string,
    data?: NotifyNativeData,
  ) => Promise<{ shown: boolean; reason?: string } | void>;
  getOsPermissions?: () => Promise<Record<string, string>>;
  requestOsPermission?: (kind: string) => Promise<string>;
  openOsPermissionSettings?: (kind: string) => Promise<void>;
  getComputerPermissions?: () => Promise<Record<string, string>>;
  getDaemonSetup?: () => Promise<DaemonSetupState>;
  runDaemonSetup?: (
    token: string,
  ) => Promise<{ ok: boolean; error?: string; detail?: string }>;
  reportWindowState?: (state: DesktopWindowState) => void;
  onWindowRole?: (cb: (role: DesktopWindowRole) => void) => void;
  getShortcuts: () => Promise<Record<string, string>>;
  getShortcutConfig?: () => Promise<DesktopShortcutConfig>;
  setShortcut: (
    key: string,
    accelerator: string,
  ) => Promise<Record<string, string>>;
  paletteNavigate: (path: string) => void;
  paletteHide: () => void;
  paletteReady: (mode: "compose" | "search") => void;
  onPaletteShow: (cb: () => void) => () => void;
  onComposeShow?: (cb: () => void) => () => void;
  composeSubmit?: (data: {
    conversationId?: string;
    navigate: boolean;
  }) => void;
  openExternal?: (url: string) => Promise<void>;
  getSystemIdleSeconds?: () => Promise<number>;
  isTabWindow?: boolean;
  isWarmSpare?: boolean;
  detachTab?: (path: string) => Promise<void>;
  attachTab?: (path: string) => Promise<void>;
  onAdoptTab?: (cb: (path: string) => void) => void;
  appWindow?: string | null;
  openAppWindow?: (app: string, path?: string | null) => Promise<boolean>;
  routeNavigate?: (path: string) => Promise<boolean>;
  raiseApp?: (pid: number) => Promise<boolean>;
  isPeopleWindow?: boolean;
  isPaletteWindow?: boolean;
  isAgentDockWindow?: boolean;
  openPeopleWindow?: () => Promise<void>;
  closePeopleWindow?: () => Promise<void>;
  setAlwaysOnTop?: (on: boolean) => Promise<boolean>;
  getAlwaysOnTop?: () => Promise<boolean>;
  isCallPanelWindow?: boolean;
  openCallPanel?: (
    roomKey: string,
    opts?: {
      mic?: boolean;
      camera?: boolean;
      scribe?: boolean;
      size?: CallWindowSizeRequest;
    },
  ) => Promise<void>;
  showCallPanel?: () => Promise<boolean>;
  closeCallPanel?: (opts?: { ended?: boolean }) => Promise<void>;
  reportCallPanelState?: (state: {
    room: string | null;
    mic: boolean;
    camera: boolean;
    scribe: boolean;
  }) => void;
  voiceHostReady?: () => void;
  onCallPanelOpen?: (cb: (payload: VoiceOpenPayload) => void) => void;
  onCallPanelShow?: (cb: () => void) => void;
  voiceCommand?: (cmd: string, args?: unknown[]) => Promise<boolean>;
  onVoiceCommand?: (
    cb: (payload: { cmd: string; args: unknown[] }) => void,
  ) => void;
  voiceMirror?: (payload: VoiceMirror) => void;
  onVoiceMirror?: (cb: (payload: VoiceMirror) => void) => void;
  getVoiceWindowState?: () => Promise<{
    size: VoiceWindowShape;
    callSize: CallSize;
  } | null>;
  setCallWindowSize?: (
    size: CallWindowSizeRequest,
  ) => Promise<CallWindowSizeRequest | null>;
  getCallWindowSize?: () => Promise<CallWindowSizeRequest | null>;
  setCallWindowInteractive?: (on: boolean) => void;
  setCallWindowContentSize?: (size: {
    width: number;
    height: number;
    pinY?: number;
  }) => void;
  setCallWindowDragging?: (on: boolean) => void;
  setRingAttention?: (on: boolean) => void;
  openFacesWindow?: () => Promise<void>;
  closeFacesWindow?: () => Promise<void>;
  getDisplaySources?: (opts?: {
    types?: Array<"screen" | "window">;
  }) => Promise<DesktopDisplaySource[]>;
  selectDisplaySource?: (id: string | null) => Promise<boolean>;
  hostPolicy?: (patch?: {
    permissions?: string[];
    hosts?: string[];
  }) => Promise<{
    permissions: string[];
    hosts: string[];
    version: string;
  } | null>;
  onMeetingDetected?: (cb: (offer: MeetingOffer) => void) => void;
  onShellProcessGone?: (cb: (report: ShellProcessGone) => void) => void;
  onAppEditCommand?: (cb: (command: "undo" | "redo") => void) => () => void;
  setMenuKeys?: (keys: DesktopMenuKeysPayload | null) => void;
  getMeetingDetect?: () => Promise<MeetingDetectConfig>;
  setMeetingDetect?: (patch: {
    mode?: MeetingDetectMode;
    never?: string[];
  }) => Promise<{ mode: MeetingDetectMode; never: string[] }>;
  isMeetingOfferWindow?: boolean;
  meetingOfferSize?: (size: { width: number; height: number }) => void;
  meetingOfferHide?: () => void;
  meetingOfferOpenCall?: (transcriptId: string) => void;
  isCallRingWindow?: boolean;
  isTransparentWindow?: boolean;
  openCallRingWindow?: () => Promise<boolean>;
  callRingSize?: (size: { width: number; height: number }) => void;
  callRingHide?: () => void;
  callRingAnswer?: (inviteId: string, roomKey: string) => void;
  onCallRingAccept?: (
    cb: (payload: { inviteId: string; roomKey: string }) => void,
  ) => void;
  call?: <T = unknown>(name: string, ...args: unknown[]) => Promise<T>;
  subscribe?: (name: string, cb: (payload: unknown) => void) => () => void;
  platform: string;
}
