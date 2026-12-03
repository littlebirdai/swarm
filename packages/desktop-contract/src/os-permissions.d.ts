export type AppPermissionKind =
  | "notifications"
  | "microphone"
  | "camera"
  | "screen";

export type ComputerPermissionKind = "computerAccessibility" | "computerScreen";

export type OsPermissionKind = AppPermissionKind | ComputerPermissionKind;

export type PermissionReadiness = "granted" | "ask" | "off" | "unknown" | "n/a";

export type PermissionMap = Record<AppPermissionKind, PermissionReadiness>;

export type ComputerPermissionMap = Record<
  ComputerPermissionKind,
  PermissionReadiness
>;

export declare const OS_PERMISSION_KINDS: readonly AppPermissionKind[];
export declare const COMPUTER_PERMISSION_KINDS: readonly ComputerPermissionKind[];
export declare const PERMISSION_READINESS: readonly PermissionReadiness[];

export declare function asReadiness(value: unknown): PermissionReadiness;

export declare function authorizationStatusToReadiness(
  status: unknown,
): PermissionReadiness;

export declare function mediaStatusToReadiness(
  status: unknown,
): PermissionReadiness;
