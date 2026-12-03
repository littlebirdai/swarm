// Which window a notification's click lands in, which window plays the sound,
// and which duplicate reports collapse into one banner. No Electron here —
// main.js feeds it plain window descriptors.
//
// The routing itself is @platform/desktop's now. Its default route table IS
// this one (the package was lifted from this file), so `areas` and
// `entityQueryParams` are left alone; what codecast adds on top is the people
// window, which the package knows nothing about and takes as two hooks.
//
// Window descriptors main.js supplies:
//   { id, isMain, isPeople, isCallPanel, focused, lastFocusedAt, active, open, inCall }
//   active:   the path this window shows now (main: its active tab; detached: its URL)
//   open:     [{ id, path }] every surface the window could switch to (main: its tabs)
//   inCall:   this renderer hosts a connected huddle
//   isPeople: the people window — the floating buddy list. It IS the phone: it
//             carries the roster, the call and walkie pumps and their sounds.
//
// Exports areaOf, classifyRoute, sameEntity, scoreWindow, pickWindow,
// chooseLeader and RecentKeys unchanged, plus BannerGate — codecast's own
// decision about WHETHER a banner goes up at all (see the block below it).

const { createNotificationRouter } =
  require("@platform/desktop").notificationRouter;
const { appForRoute } = require("@codecast/desktop-contract/app-windows");
const {
  BannerGate: SharedBannerGate,
  bannerRank,
  notificationRoute,
} = require("@codecast/desktop-contract/banner-gate");

const router = createNotificationRouter({
  // The people window answers every ring. Keyed on the banner's KIND, not its
  // route, because a call or walkie banner usually carries the DM route it came
  // from — which would otherwise send the click to whichever window shows that
  // conversation, away from the window hosting the audio.
  //
  // Below it, the Chat and Work windows own their routes outright: a chat
  // banner lands in the Chat window even when the main window shows that
  // very channel (an exact match scores 100), because chat stays in chat.
  windowBonus: (win, target) => {
    const kind = (target && target.kind) || null;
    const ring = kind === "call" || kind === "walkie";
    if (win.isPeople && ring) return 110;
    // The voice window and the people window draw no dashboard, so a page
    // navigated into them has no chrome and no way out: a chat banner once
    // turned the float of faces into a small frameless chat window. Below
    // pickWindow's floor, so they are never picked for anything else.
    if ((win.isPeople || win.isCallPanel) && !ring) return -1;
    const route = target && target.route;
    if (win.app && route && appForRoute(route) === win.app) return 105;
    return null;
  },

  // While a people window exists it plays the notification sounds, focused or
  // not: it is the phone, it mounts the call and walkie pumps, and its sounds
  // are the ones that must never be missed. With no people window the package's
  // rule stands: the focused window, else the main window, else the window
  // focused most recently.
  //
  // THE CALL PANEL DOES NOT TAKE LEADERSHIP, and that is a decision rather than
  // an omission. The two kinds of sound come apart cleanly:
  //
  //   The call's OWN sounds — someone joining or leaving the room — are not
  //   gated on the leader at all (lib/sounds soundCallJoin/soundCallLeave check
  //   only whether sounds are on). They fire in the renderer holding the room,
  //   which IS the panel. So the panel already sounds its own call, with no rule
  //   needed, and giving it leadership would change nothing about them.
  //
  //   What the leader gates is ANNOUNCEMENTS — a ring, a knock, a walkie burst,
  //   a message. Those are things arriving from outside the call, and the window
  //   that should announce them is the phone: the buddy list if there is one,
  //   else wherever the person is looking. Handing them to the panel would move
  //   the ringer into a window that appears when a call starts and disappears
  //   when it ends — a phone that comes and goes with the conversation.
  //
  // So the panel is an ordinary window here. It is in `appWindows` because
  // `anyInCall` is computed from these descriptors and that is what tells every
  // other window to show "in a huddle in another window", and because a focused
  // panel with no buddy list open should sound what it is looking at — which the
  // existing focused-window rule already gives it.
  preferredLeader: (windows) => windows.find((w) => w.isPeople) || null,
});

// ---------------------------------------------------------------------------
// BannerGate — whether an OS banner goes up (ct-49551). Pure: main.js hands it
// window descriptors and a payload, it answers and calls `deliver`.
//
// Three rules, all borrowed from Orca (src/main/ipc/notifications.ts,
// notification-burst-cooldown.ts, agent-task-complete-policy.ts):
//
//   1. Focused AND on screen. The old rule dropped every banner while ANY app
//      window held focus, so a session finishing in a tab you were not looking
//      at said nothing at all. Suppress only when a focused window already
//      shows the very thing the banner is about — there the toast and the bell
//      say it, and a banner on top is noise.
//   2. Per-conversation cooldown, 5 s. A session that flips ready → needs
//      permission → ready inside a few seconds is one episode, not three
//      banners. Bounded to 50 keys so a long-lived shell cannot grow a key per
//      conversation forever.
//   3. Completion grace, 250 ms. A permission request and a completion for one
//      conversation arrive together; hold the request that long so the
//      completion — which says what actually happened — is the one that fires.
// ---------------------------------------------------------------------------

// True when a window the user is looking at already shows what the banner is
// about. `sameEntity` needs an entity on both sides, so a routeless banner — or
// a window sitting on a bare list page — is never "the active view".
function showsBannerEntity(windows, route) {
  if (!route) return false;
  return (windows || []).some(
    (w) => w && w.focused && router.sameEntity(w.active, route),
  );
}

class BannerGate extends SharedBannerGate {
  constructor(opts = {}) {
    const recent = new router.RecentKeys(
      60_000,
      opts.now || (() => Date.now()),
    );
    super({
      ...opts,
      shows: showsBannerEntity,
      claim: (payload) => recent.claim(router.RecentKeys.keyFor(payload)),
    });
  }

  admit(windows, payload) {
    return super.admit(windows, (payload && payload.data) || {}, payload);
  }
}

module.exports = { ...router, BannerGate, bannerRank, notificationRoute };
