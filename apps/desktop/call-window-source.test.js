const { test } = require("node:test");
const assert = require("node:assert");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

// ── The window's own construction options ─────────────────────────────────
//
// Read out of main.js rather than exercised, because constructing a
// BrowserWindow needs a running Electron app and this is the one property of
// the window that cannot be changed afterwards. `transparent` and `frame` are
// decided at construction: get them wrong and the fix is a new build, which is
// exactly why the float and the stage had to become one window.

const CREATE_CALL_WINDOW = (() => {
  const src = readFileSync(join(__dirname, "main.js"), "utf8");
  const start = src.indexOf("function ensureCallWindow(");
  assert.ok(start > 0, "ensureCallWindow not found in main.js");
  const end = src.indexOf("callWindow = win;", start);
  assert.ok(end > start, "ensureCallWindow's window assignment not found");
  return src.slice(start, end);
})();

test("the call window is born frameless and see-through", () => {
  for (const option of [
    "frame: false",
    "transparent: true",
    'backgroundColor: "#00000000"',
    "hasShadow: false",
  ]) {
    assert.ok(
      CREATE_CALL_WINDOW.includes(option),
      `ensureCallWindow is missing \`${option}\``,
    );
  }
});

test("the call window has no title bar and no traffic lights", () => {
  // The stage draws its own card, drags by its own header row and closes by its
  // own button. A titleBarStyle here would put OS buttons on a transparent
  // window and cut a rectangle out of the float.
  assert.ok(!/titleBarStyle/.test(CREATE_CALL_WINDOW));
  assert.ok(!/trafficLightPosition/.test(CREATE_CALL_WINDOW));
  // An opaque backgroundColor would fill the glass in the float.
  assert.ok(!/backgroundColor: "#(?!00000000)/.test(CREATE_CALL_WINDOW));
});

test("the call window keeps the FaceDetector flag, because it draws the faces", () => {
  // Chromium stopped exposing the Shape Detection API by default; without this
  // the faces fall back to a center crop that does not follow anybody.
  assert.ok(CREATE_CALL_WINDOW.includes('enableBlinkFeatures: "FaceDetector"'));
});

test("the call window is not throttled when it is behind other windows", () => {
  // It holds the media, and the float exists to be looked at from another app.
  assert.ok(CREATE_CALL_WINDOW.includes("backgroundThrottling: false"));
});

test("the float never gets a second window, and the old per-state spots are gone", () => {
  // The circles used to be a window of their own, the idle faces a third,
  // and each state of the voice window had a spot of its own to jump to.
  // One window, one anchor: the old channels and the old placements stay dead.
  const src = readFileSync(join(__dirname, "main.js"), "utf8");
  for (const dead of [
    "report-faces-state",
    "set-faces-size",
    "createFacesWindow",
    "facesWindow.",
    "set-faces-window-",
    "get-faces-window-open",
    "circlesPosition",
    "walkiePosition",
    "ringPosition",
    "CALL_WALKIE_",
    "CALL_CIRCLES_",
  ]) {
    assert.ok(!src.includes(dead), `main.js still refers to \`${dead}\``);
  }
});
