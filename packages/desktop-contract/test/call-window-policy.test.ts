import { test } from "bun:test";
import assert from "node:assert";
import {
  callWindowTitle,
  shouldHideCallWindow,
  callWindowChrome,
  callWindowPlacementKey,
  floatCornerFor,
  floatAnchorOf,
  floatPositionFor,
  normalizeCallWindowSize,
  isCallSize,
  CALL_SIZES,
  CALL_WINDOW_SIZES,
  LEGACY_FLOAT_SIZES,
} from "@codecast/desktop-contract/call-window-policy";

// A live call is at stake in every one of these, and the shell is the only
// side that can see the windows, so the rule is pinned here rather than
// inferred from whichever window happens to be closing.

const facts = (over: Record<string, unknown> = {}) => ({
  ended: false,
  quitting: false,
  host: false,
  room: "dm:a:b",
  ...over,
});

test("closing the window with a live huddle hides it", () => {
  // The huddle has a window of its own and stays in it: the main window is
  // not a fallback surface for a call.
  assert.equal(shouldHideCallWindow(facts({})), true);
});

test("hiding keeps the huddle; for an older renderer, hang-up and quit actually close", () => {
  assert.equal(shouldHideCallWindow(facts({ ended: true })), false);
  assert.equal(shouldHideCallWindow(facts({ quitting: true })), false);
});

test("a voice host is never destroyed by its own hang-up, only by the app quitting", () => {
  // It holds the walkie's ear between calls. Destroying it on hang-up would
  // cost the next burst a renderer boot before anybody could hear it.
  assert.equal(shouldHideCallWindow(facts({ ended: true, host: true })), true);
  assert.equal(shouldHideCallWindow(facts({ host: true })), true);
  assert.equal(
    shouldHideCallWindow(facts({ quitting: true, host: true })),
    false,
  );
  assert.equal(
    shouldHideCallWindow(facts({ ended: true, quitting: true, host: true })),
    false,
  );
});

// ── The shapes ────────────────────────────────────────────────────────────

test("four shapes: the stage, the float, the wall and idle", () => {
  // The float is the one shape for every state of the row. A burst becoming
  // a call is the same shape drawing something else, so the window keeps
  // its media and its place.
  assert.deepEqual(CALL_SIZES, ["panel", "float"]);
  assert.deepEqual(CALL_WINDOW_SIZES, ["panel", "float", "wall", "idle"]);
  for (const size of CALL_SIZES) assert.equal(isCallSize(size), true, size);
  for (const size of ["wall", "idle", "nonsense"])
    assert.equal(isCallSize(size), false, size);
});

test("the shapes the row replaced all land on the float", () => {
  // An older web build still names them. Each was a floating glance; the
  // float is that glance, so none of them may fall to the stage.
  assert.deepEqual(LEGACY_FLOAT_SIZES, [
    "ring",
    "walkie",
    "circles",
    "speaker",
    "tiny",
    "faces",
  ]);
  for (const size of LEGACY_FLOAT_SIZES)
    assert.equal(normalizeCallWindowSize(size), "float", size);
});

test("an unknown size lands on the stage, never on a click-through window", () => {
  // The size arrives over IPC from a renderer, on a channel that changes what
  // the window IS. Anything unrecognized has to fail to the window a person
  // can see and click.
  for (const bad of ["banana", "", null, undefined, 3, {}]) {
    assert.equal(normalizeCallWindowSize(bad), "panel", String(bad));
  }
  for (const size of CALL_WINDOW_SIZES)
    assert.equal(normalizeCallWindowSize(size), size);
});

// ── What kind of window each shape is ─────────────────────────────────────

test("the stage is an ordinary window: no float, no click-through, resizable", () => {
  assert.deepEqual(callWindowChrome("panel"), {
    alwaysOnTop: false,
    visibleOnAllWorkspaces: false,
    clickThrough: false,
    resizable: true,
  });
});

test("the float is above the work, on every desktop, and lets the mouse through", () => {
  assert.deepEqual(callWindowChrome("float"), {
    alwaysOnTop: true,
    level: "status",
    visibleOnAllWorkspaces: true,
    clickThrough: true,
    resizable: false,
  });
});

test("the float and the click-through move together", () => {
  // Apart they are each a bug: a window that floats over everything and still
  // takes every click is a pane sitting on somebody's work, and a
  // click-through window that is NOT on top is one you cannot reach at all.
  for (const size of [...CALL_SIZES, "nonsense"]) {
    const chrome = callWindowChrome(size);
    assert.equal(chrome.alwaysOnTop, chrome.clickThrough, size);
    assert.equal(chrome.resizable, !chrome.clickThrough, size);
  }
});

test("the wall is an ordinary window that floats only by its own pin", () => {
  // The buddy list: a card the person resizes and clicks in. Its pin is the
  // one it always had, above other apps and following the person between
  // desktops, and nothing about it is ever click-through.
  assert.deepEqual(callWindowChrome("wall"), {
    alwaysOnTop: false,
    visibleOnAllWorkspaces: false,
    clickThrough: false,
    resizable: true,
  });
  assert.deepEqual(callWindowChrome("wall", { pinned: true }), {
    alwaysOnTop: true,
    visibleOnAllWorkspaces: true,
    clickThrough: false,
    resizable: true,
  });
  // The pin means nothing to any other shape.
  assert.deepEqual(
    callWindowChrome("panel", { pinned: true }),
    callWindowChrome("panel"),
  );
  assert.deepEqual(
    callWindowChrome("float", { pinned: true }),
    callWindowChrome("float"),
  );
});

// ── Where each shape is remembered ────────────────────────────────────────

test("the stage's bounds, the float's anchor and the wall's rectangle are remembered separately", () => {
  // Saving one over another would drag each shape to where the other was
  // last left. A hidden window is nowhere.
  assert.equal(callWindowPlacementKey("panel"), "bounds");
  assert.equal(callWindowPlacementKey("float"), "float");
  assert.equal(callWindowPlacementKey("wall"), "wall");
  assert.equal(callWindowPlacementKey("idle"), null);
  // The old names share the float's one anchor: there is no strip corner and
  // no ring corner left to jump to.
  for (const size of LEGACY_FLOAT_SIZES)
    assert.equal(callWindowPlacementKey(size), "float", size);
});

// ── The anchor ────────────────────────────────────────────────────────────

const AREA = { x: 0, y: 0, width: 1600, height: 1000 };

test("the corner is the one the window sits nearest, ties to the top and the right", () => {
  assert.equal(
    floatCornerFor({ x: 1300, y: 30, width: 200, height: 80 }, AREA),
    "top-right",
  );
  assert.equal(
    floatCornerFor({ x: 1300, y: 880, width: 200, height: 80 }, AREA),
    "bottom-right",
  );
  assert.equal(
    floatCornerFor({ x: 40, y: 880, width: 200, height: 80 }, AREA),
    "bottom-left",
  );
  assert.equal(
    floatCornerFor({ x: 40, y: 30, width: 200, height: 80 }, AREA),
    "top-left",
  );
  // Dead centre: the default corner, so a first drag that lands in the
  // middle does not flip the row to growing rightwards.
  assert.equal(
    floatCornerFor({ x: 700, y: 460, width: 200, height: 80 }, AREA),
    "top-right",
  );
  // A display that does not start at the origin is measured from its own edge.
  assert.equal(
    floatCornerFor(
      { x: 1700, y: 30, width: 200, height: 80 },
      { x: 1600, y: 0, width: 1600, height: 1000 },
    ),
    "top-left",
  );
});

test("the anchor is the corner's screen point, and hanging a size from it lands the same corner back", () => {
  const bounds = { x: 1300, y: 30, width: 200, height: 80 };
  for (const corner of [
    "top-left",
    "top-right",
    "bottom-left",
    "bottom-right",
  ] as const) {
    const anchor = floatAnchorOf(bounds, corner);
    assert.equal(anchor.corner, corner);
    // The same window, hung from its own anchor, sits where it was.
    assert.deepEqual(
      floatPositionFor(anchor, bounds),
      { x: 1300, y: 30 },
      corner,
    );
    // A bigger window hung from the same anchor keeps that corner put and
    // grows away from it.
    const bigger = floatPositionFor(anchor, { width: 300, height: 120 });
    const grown = { ...bigger, width: 300, height: 120 };
    assert.deepEqual(floatAnchorOf(grown, corner), anchor, corner);
  }
  assert.deepEqual(floatAnchorOf(bounds, "top-right"), {
    x: 1500,
    y: 30,
    corner: "top-right",
  });
  assert.deepEqual(floatAnchorOf(bounds, "bottom-left"), {
    x: 1300,
    y: 110,
    corner: "bottom-left",
  });
});

// Window switchers list the voice window by name, and it wears every shape.
test("the voice window is named for the shape it is in", () => {
  assert.equal(callWindowTitle("panel"), "Codecast Call");
  assert.equal(callWindowTitle("float"), "Codecast Faces");
  assert.equal(callWindowTitle("wall"), "Codecast People");
  assert.equal(callWindowTitle("idle"), "Codecast Voice");
  for (const size of LEGACY_FLOAT_SIZES)
    assert.equal(callWindowTitle(size), "Codecast Faces", size);
});
