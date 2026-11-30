import { createHash } from "node:crypto";
import { join } from "node:path";
import { createTranscriptUplink } from "@codecast/edge-client";
import { defaultConfigDir } from "./config/configDir.js";
import { readSharedConfig } from "./config/sharedConfig.js";
import { resolveSiteUrl } from "./config/types.js";
import { deviceId } from "./remote/device.js";
import type { SyncService } from "./syncService.js";

export function openTranscriptUplink(
  sync: Pick<SyncService, "replayTranscriptWrite">,
  options: {
    convexUrl: string;
    siteUrl?: string;
    configDir?: string;
    account: string;
    machine?: string;
    bearer: () => string | null;
  },
) {
  const machine = options.machine ?? deviceId();
  const configDir = options.configDir ?? defaultConfigDir();
  const stored = readSharedConfig(configDir);
  return createTranscriptUplink({
    siteUrl:
      options.siteUrl ||
      resolveSiteUrl({ ...stored, convex_url: options.convexUrl }),
    spoolPath: join(
      configDir,
      "transcript-uplink",
      createHash("sha256")
        .update(JSON.stringify([options.convexUrl, options.account, machine]))
        .digest("hex") + ".json",
    ),
    bearer: options.bearer,
    fallback: (write) => {
      const bearer = options.bearer();
      if (!bearer) throw new Error("Transcript device credentials unavailable");
      return sync.replayTranscriptWrite(write, bearer);
    },
  });
}
