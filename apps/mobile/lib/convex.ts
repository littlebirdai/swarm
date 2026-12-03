import {
  convexOrigin,
  isTrustedImageSrc as isTrustedImageSrcFor,
  isTrustedVideoSrc as isTrustedVideoSrcFor,
  resolveConvexUrl,
} from "@codecast/network/convex-url";
import { countingWebSocket } from "@codecast/network/socket-stats";
import { ConvexReactClient } from "convex/react";
import { STORE_SHOTS } from "./storeShots/flag";

export const CONVEX_URL = resolveConvexUrl(process.env.EXPO_PUBLIC_CONVEX_URL);

export const CONVEX_ORIGIN = convexOrigin(CONVEX_URL);

export function isTrustedImageSrc(src: string): boolean {
  return isTrustedImageSrcFor(src, CONVEX_ORIGIN);
}

export function isTrustedVideoSrc(src: string): boolean {
  return isTrustedVideoSrcFor(src, CONVEX_ORIGIN);
}

// Store shots mode (lib/storeShots/flag) swaps in an offline stub: the app
// renders the fixture world and no socket opens.
export const convex: ConvexReactClient = STORE_SHOTS
  ? require("./storeShots/convexStub").storeShotsConvex
  : new ConvexReactClient(CONVEX_URL, {
      unsavedChangesWarning: false,
      webSocketConstructor: countingWebSocket(),
    });
