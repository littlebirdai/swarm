export const DESKTOP_APPS = {
  chat: {
    title: "Chat",
    home: "/chat",
    nav: "tabs",
    sections: [
      { path: "/chat", label: "Messages" },
      { path: "/calls", label: "Calls" },
    ],
    routes: ["/chat", "/community", "/calls"],
  },
  work: {
    title: "Work",
    home: "/tasks",
    nav: "sidebar",
    sections: [
      { path: "/initiatives", label: "Initiatives" },
      { path: "/projects", label: "Projects" },
      { path: "/tasks", label: "Tasks" },
      { path: "/docs", label: "Docs", also: ["/plans"] },
    ],
    routes: ["/projects", "/tasks", "/docs", "/initiatives", "/plans"],
  },
};

export const DESKTOP_APP_NAMES = Object.keys(DESKTOP_APPS);

export function isDesktopApp(name) {
  return (
    typeof name === "string" &&
    Object.prototype.hasOwnProperty.call(DESKTOP_APPS, name)
  );
}

function cleanPath(path) {
  return typeof path === "string" ? path.split("?")[0].split("#")[0] : "";
}

export function appForRoute(path) {
  const clean = cleanPath(path);
  for (const name of DESKTOP_APP_NAMES) {
    for (const prefix of DESKTOP_APPS[name].routes) {
      if (clean === prefix || clean.startsWith(prefix + "/")) return name;
    }
  }
  return null;
}

export function sectionForRoute(app, path) {
  if (!isDesktopApp(app)) return null;
  const clean = cleanPath(path);
  const under = (prefix) => clean === prefix || clean.startsWith(prefix + "/");
  return (
    DESKTOP_APPS[app].sections.find(
      (s) => under(s.path) || (s.also ?? []).some(under),
    ) ?? null
  );
}

export function placeRoute(path, here, open) {
  const app = appForRoute(path);
  if (app && app !== here && open && open[app]) return app;
  if (here && app !== here) return "main";
  return "here";
}
