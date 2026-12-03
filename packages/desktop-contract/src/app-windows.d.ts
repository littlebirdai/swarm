export type DesktopApp = "chat" | "work";

export type DesktopAppSection = {
  readonly path: string;
  readonly label: string;
  readonly also?: readonly string[];
};

export type DesktopAppSpec = {
  readonly title: string;
  readonly home: string;
  readonly nav: "tabs" | "sidebar";
  readonly sections: readonly DesktopAppSection[];
  readonly routes: readonly string[];
};

export declare const DESKTOP_APPS: {
  readonly chat: {
    readonly title: "Chat";
    readonly home: "/chat";
    readonly nav: "tabs";
    readonly sections: readonly [
      { readonly path: "/chat"; readonly label: "Messages" },
      { readonly path: "/calls"; readonly label: "Calls" },
    ];
    readonly routes: readonly ["/chat", "/community", "/calls"];
  };
  readonly work: {
    readonly title: "Work";
    readonly home: "/tasks";
    readonly nav: "sidebar";
    readonly sections: readonly [
      { readonly path: "/initiatives"; readonly label: "Initiatives" },
      { readonly path: "/projects"; readonly label: "Projects" },
      { readonly path: "/tasks"; readonly label: "Tasks" },
      {
        readonly path: "/docs";
        readonly label: "Docs";
        readonly also: readonly ["/plans"];
      },
    ];
    readonly routes: readonly [
      "/projects",
      "/tasks",
      "/docs",
      "/initiatives",
      "/plans",
    ];
  };
};

export declare const DESKTOP_APP_NAMES: readonly DesktopApp[];

export declare function isDesktopApp(name: unknown): name is DesktopApp;

export declare function appForRoute(
  path: string | null | undefined,
): DesktopApp | null;

export declare function sectionForRoute(
  app: unknown,
  path: string | null | undefined,
): DesktopAppSection | null;

export type RoutePlace = "here" | "main" | DesktopApp;

export declare function placeRoute(
  path: string,
  here: DesktopApp | null,
  open: Partial<Record<DesktopApp, boolean>> | null | undefined,
): RoutePlace;
