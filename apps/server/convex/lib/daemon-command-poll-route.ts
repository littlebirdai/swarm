import type { HttpRouter } from "convex/server";
import { api } from "../_generated/api";
import { registerCliRoute } from "./cliRoute";

export const DAEMON_COMMAND_POLL_PATH = "/cli/commands";

const optionalText = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

export function registerDaemonCommandPollRoute(http: HttpRouter): void {
  registerCliRoute(
    http,
    DAEMON_COMMAND_POLL_PATH,
    async (ctx, body) => ({
      commands: await ctx.runQuery(api.users.getMyPendingCommands, {
        api_token: typeof body?.api_token === "string" ? body.api_token : "",
        device_id: optionalText(body?.device_id),
        boot_id: optionalText(body?.boot_id),
      }),
    }),
    { forwardDeviceId: true },
  );
}
