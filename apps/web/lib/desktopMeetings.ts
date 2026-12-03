import type {
  MeetingDetectConfig,
  MeetingOffer,
} from "@codecast/desktop-contract/bridge";
import type { MeetingDetectMode } from "@codecast/desktop-contract/meeting-detector";
import { bridge, isElectron } from "./desktop";

// ---------------------------------------------------------------------------
// Meeting detection (the desktop shell — main.js, meeting-detector.mjs).
//
// The setting is PER MACHINE, kept in the shell's settings.json rather than in
// the roaming client prefs, and that is a decision rather than an accident.
// Detection happens where the meeting apps run: a laptop with Zoom installed
// and a desktop without it want different answers, "never for Webex" names
// software installed on one machine, and the poller has to read the setting
// with no renderer awake at all.
// ---------------------------------------------------------------------------

export type { MeetingDetectConfig, MeetingDetectMode, MeetingOffer };

/** Whether this build can detect meetings — false in a browser and on desktop
 *  builds older than this feature. */
export function canDetectMeetings(): boolean {
  return isElectron() && !!bridge("getMeetingDetect");
}

export function getMeetingDetect(): Promise<MeetingDetectConfig | null> {
  return bridge("getMeetingDetect")?.() ?? Promise.resolve(null);
}

export function setMeetingDetect(patch: {
  mode?: MeetingDetectMode;
  never?: string[];
}): Promise<{ mode: MeetingDetectMode; never: string[] } | null> {
  return bridge("setMeetingDetect")?.(patch) ?? Promise.resolve(null);
}

/** Subscribe to the shell's offers. A no-op everywhere it isn't supported, so
 *  the caller needs no gate of its own. */
export function onMeetingDetected(cb: (offer: MeetingOffer) => void): void {
  bridge("onMeetingDetected")?.(cb);
}

/** True only in the shell's dedicated /meeting-offer window. */
export function isMeetingOfferWindow(): boolean {
  return isElectron() && !!window.__CODECAST_ELECTRON__?.isMeetingOfferWindow;
}

/** Report the offer window's content size; the shell reshapes the window and
 *  reveals it (without focus) on the first report. */
export function meetingOfferSize(size: {
  width: number;
  height: number;
}): void {
  bridge("meetingOfferSize")?.(size);
}

export function meetingOfferHide(): void {
  bridge("meetingOfferHide")?.();
}

/** Open a recording's transcript in the main window (the offer window is a
 *  card, not a place to read). */
export function meetingOfferOpenCall(transcriptId: string): void {
  bridge("meetingOfferOpenCall")?.(transcriptId);
}
