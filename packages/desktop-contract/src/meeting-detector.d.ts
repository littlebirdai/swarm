export type MeetingAppId = "zoom" | "teams" | "webex" | "facetime";

export type MeetingApp = {
  readonly id: MeetingAppId;
  readonly name: string;
  readonly binaries: readonly string[];
  readonly bundles: readonly string[];
};

export type MeetingDetectMode = "off" | "ask" | "auto";

export type MeetingDetectSetting = {
  mode: MeetingDetectMode;
  never: string[];
};

export type MeetingDecision = "skip" | "ask" | "auto";

export declare const MEETING_APPS: readonly MeetingApp[];
export declare const MEETING_MODES: readonly MeetingDetectMode[];
export declare const DEFAULT_MEETING_DETECT: Readonly<MeetingDetectSetting>;

export declare function mergeMeetingDetect(
  persisted: unknown,
): MeetingDetectSetting;

export declare function meetingAppList(): Array<{
  id: MeetingAppId;
  name: string;
}>;

export declare function meetingAppName(id: string): string;

export declare function matchProcess(
  line: string | null | undefined,
): MeetingAppId | null;

export declare function detectMeetingApps(
  psOutput: string | null | undefined,
): MeetingAppId[];

export declare function startedApps<T extends string>(
  prev: readonly T[] | null | undefined,
  next: readonly T[],
): T[];

export declare function decideOffer(
  settings: unknown,
  appId: string,
): MeetingDecision;
