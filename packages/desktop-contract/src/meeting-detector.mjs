export const MEETING_APPS = [
  {
    id: "zoom",
    name: "Zoom",
    binaries: ["zoom.us", "ZoomPhone"],
    bundles: ["zoom.us.app"],
  },
  {
    id: "teams",
    name: "Microsoft Teams",
    binaries: ["MSTeams", "Microsoft Teams", "Teams"],
    bundles: [
      "Microsoft Teams.app",
      "Microsoft Teams (work or school).app",
      "Microsoft Teams classic.app",
    ],
  },
  {
    id: "webex",
    name: "Webex",
    binaries: ["Webex", "Cisco Webex Meetings", "Meeting Center"],
    bundles: ["Webex.app", "Cisco Webex Meetings.app"],
  },
  {
    id: "facetime",
    name: "FaceTime",
    binaries: ["FaceTime"],
    bundles: ["FaceTime.app"],
  },
];

export const MEETING_MODES = ["off", "ask", "auto"];
export const DEFAULT_MEETING_DETECT = { mode: "ask", never: [] };

export function mergeMeetingDetect(persisted) {
  const mode = MEETING_MODES.includes(persisted?.mode)
    ? persisted.mode
    : DEFAULT_MEETING_DETECT.mode;
  const never = Array.isArray(persisted?.never)
    ? persisted.never.filter((id) => MEETING_APPS.some((a) => a.id === id))
    : [];
  return { mode, never: [...new Set(never)].sort() };
}

export function meetingAppList() {
  return MEETING_APPS.map(({ id, name }) => ({ id, name }));
}

export function meetingAppName(id) {
  return MEETING_APPS.find((a) => a.id === id)?.name ?? id;
}

export function matchProcess(line) {
  const cmd = String(line || "").trim();
  if (!cmd) return null;
  const base = cmd.slice(cmd.lastIndexOf("/") + 1);
  for (const app of MEETING_APPS) {
    if (app.binaries.includes(base)) return app.id;
    for (const bundle of app.bundles) {
      if (cmd.includes(`/${bundle}/Contents/MacOS/`)) return app.id;
    }
  }
  return null;
}

export function detectMeetingApps(psOutput) {
  const found = new Set();
  for (const line of String(psOutput || "").split("\n")) {
    const id = matchProcess(line);
    if (id) found.add(id);
  }
  return [...found].sort();
}

export function startedApps(prev, next) {
  if (prev === null || prev === undefined) return [];
  const before = new Set(prev);
  return next.filter((id) => !before.has(id));
}

export function decideOffer(settings, appId) {
  const { mode, never } = mergeMeetingDetect(settings);
  if (mode === "off") return "skip";
  if (never.includes(appId)) return "skip";
  return mode === "auto" ? "auto" : "ask";
}
