export declare const APP_CHANNEL_PREFIX: "app:";

export declare function appChannel<Name extends string>(
  name: Name,
): `app:${Name}`;

export declare const SHARE_CURSORS_CHANNEL: "share-cursors";
export declare const BROWSER_PANE_CHANNEL: "browser-pane";
export declare const BROWSER_PANE_CAPABILITIES_CHANNEL: "browser-pane-capabilities";
export declare const AGENT_DOCK_CHANNEL_PREFIX: "agentDock";

export declare function agentDockChannel<Verb extends string>(
  verb: Verb,
): `agentDock.${Verb}`;
