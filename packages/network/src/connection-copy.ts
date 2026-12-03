export type AppOffline = { offline: boolean; online: boolean };

export type ConnectionNotice = { title: string; detail: string };
export type ConnectionChipCopy = { label: string; detail: string };

export function connectionNotice({
  offline,
  online,
}: AppOffline): ConnectionNotice | null {
  if (!offline || online) return null;
  return {
    title: "Offline",
    detail:
      "showing locally cached data; changes will sync when the connection returns.",
  };
}

export function connectionChipCopy({
  offline,
  online,
}: AppOffline): ConnectionChipCopy | null {
  if (!offline) return null;
  return online
    ? {
        label: "Server unreachable",
        detail:
          "This app can't reach the codecast server. This view is from the cache, and it syncs when the server is back.",
      }
    : {
        label: "Offline",
        detail:
          "This device has no network. This view is from the cache, and it will sync when the connection returns.",
      };
}
