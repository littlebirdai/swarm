export type CallSize = "panel" | "float";

export type VoiceWindowShape = CallSize | "wall" | "idle";

export type LegacyFloatSize =
  | "ring"
  | "walkie"
  | "circles"
  | "speaker"
  | "tiny"
  | "faces";

export type CallWindowSizeRequest = VoiceWindowShape | LegacyFloatSize;

export declare const CALL_SIZES: readonly CallSize[];
export declare const CALL_WINDOW_SIZES: readonly VoiceWindowShape[];
export declare const LEGACY_FLOAT_SIZES: readonly LegacyFloatSize[];

export declare function normalizeCallWindowSize(
  size: unknown,
): VoiceWindowShape;

export declare function isCallSize(size: unknown): size is CallSize;

export type CallWindowChrome = {
  alwaysOnTop: boolean;
  level?: "status";
  visibleOnAllWorkspaces: boolean;
  clickThrough: boolean;
  resizable: boolean;
};

export declare function callWindowChrome(
  size: unknown,
  opts?: { pinned?: boolean },
): CallWindowChrome;

export type CallWindowPlacementKey = "bounds" | "wall" | "float";

export declare function callWindowPlacementKey(
  size: unknown,
): CallWindowPlacementKey | null;

export type FloatCorner =
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right";

export type Rect = { x: number; y: number; width: number; height: number };

export type FloatAnchor = { x: number; y: number; corner: FloatCorner };

export declare function floatCornerFor(bounds: Rect, area: Rect): FloatCorner;

export declare function floatAnchorOf(
  bounds: Rect,
  corner: FloatCorner,
): FloatAnchor;

export declare function floatPositionFor(
  anchor: FloatAnchor,
  size: { width: number; height: number },
): { x: number; y: number };

export declare function shouldHideCallWindow(state: {
  ended?: boolean;
  quitting?: boolean;
  host?: boolean;
}): boolean;

export declare const VOICE_WINDOW_TITLES: Readonly<
  Record<Exclude<VoiceWindowShape, "idle">, string>
>;

export declare function callWindowTitle(size: unknown): string;
