export const CALL_SIZES = ["panel", "float"];
export const CALL_WINDOW_SIZES = [...CALL_SIZES, "wall", "idle"];
export const LEGACY_FLOAT_SIZES = [
  "ring",
  "walkie",
  "circles",
  "speaker",
  "tiny",
  "faces",
];

export function normalizeCallWindowSize(size) {
  if (LEGACY_FLOAT_SIZES.includes(size)) return "float";
  return CALL_WINDOW_SIZES.includes(size) ? size : "panel";
}

export function isCallSize(size) {
  return CALL_SIZES.includes(size);
}

export function callWindowChrome(size, opts = {}) {
  const s = normalizeCallWindowSize(size);
  if (s === "wall") {
    const pinned = opts.pinned === true;
    return {
      alwaysOnTop: pinned,
      visibleOnAllWorkspaces: pinned,
      clickThrough: false,
      resizable: true,
    };
  }
  const floating = s !== "panel";
  return {
    alwaysOnTop: floating,
    ...(floating ? { level: "status" } : {}),
    visibleOnAllWorkspaces: floating,
    clickThrough: floating,
    resizable: !floating,
  };
}

export function callWindowPlacementKey(size) {
  const s = normalizeCallWindowSize(size);
  if (s === "panel") return "bounds";
  if (s === "wall") return "wall";
  if (s === "float") return "float";
  return null;
}

export function floatCornerFor(bounds, area) {
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  const vertical = cy > area.y + area.height / 2 ? "bottom" : "top";
  const horizontal = cx < area.x + area.width / 2 ? "left" : "right";
  return `${vertical}-${horizontal}`;
}

export function floatAnchorOf(bounds, corner) {
  const [v, h] = corner.split("-");
  return {
    x: h === "right" ? bounds.x + bounds.width : bounds.x,
    y: v === "bottom" ? bounds.y + bounds.height : bounds.y,
    corner,
  };
}

export function floatPositionFor(anchor, size) {
  const [v, h] = anchor.corner.split("-");
  return {
    x: Math.round(h === "right" ? anchor.x - size.width : anchor.x),
    y: Math.round(v === "bottom" ? anchor.y - size.height : anchor.y),
  };
}

export function shouldHideCallWindow({ ended, quitting, host }) {
  if (quitting) return false;
  if (ended && !host) return false;
  return true;
}

export const VOICE_WINDOW_TITLES = {
  panel: "Codecast Call",
  float: "Codecast Faces",
  wall: "Codecast People",
};

export function callWindowTitle(size) {
  return VOICE_WINDOW_TITLES[normalizeCallWindowSize(size)] || "Codecast Voice";
}
