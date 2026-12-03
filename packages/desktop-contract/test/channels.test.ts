import { expect, test } from "bun:test";
import {
  BROWSER_PANE_CAPABILITIES_CHANNEL,
  BROWSER_PANE_CHANNEL,
  SHARE_CURSORS_CHANNEL,
  agentDockChannel,
  appChannel,
} from "@codecast/desktop-contract/channels";

test("an app channel is the bridge's app prefix before the name", () => {
  expect(appChannel(SHARE_CURSORS_CHANNEL)).toBe("app:share-cursors");
  expect(appChannel(BROWSER_PANE_CHANNEL)).toBe("app:browser-pane");
  expect(appChannel(BROWSER_PANE_CAPABILITIES_CHANNEL)).toBe(
    "app:browser-pane-capabilities",
  );
  expect(appChannel(agentDockChannel("summon"))).toBe("app:agentDock.summon");
});
