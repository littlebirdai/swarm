import type { Command } from "commander";
import { apiPost, type PublishDeps } from "../castApi.js";
import { deviceId } from "../remote/device.js";

export function registerModGrantCommand(mod: Command, deps: PublishDeps): void {
  mod
    .command("grant <name> [capabilities...]")
    .description(
      "Let a mod's local half run in the sandbox with these capabilities (host.exec:cast, host.exec:sh, write:<prefix>, events:session.state)",
    )
    .option("--suspend", "Pause the grant: the half stops on every machine")
    .option("--revoke", "Revoke the grant and every capability it holds")
    .action(
      async (
        name: string,
        capabilities: string[],
        options: { suspend?: boolean; revoke?: boolean },
      ) => {
        const action = options.revoke
          ? "revoke"
          : options.suspend
            ? "suspend"
            : "grant";
        const bindsMachine = capabilities.some((c) => c.startsWith("host."));
        const res = await apiPost(deps, "/cli/mods/grant", {
          name,
          action,
          ...(action === "grant" ? { capabilities } : {}),
          ...(action === "grant" && bindsMachine
            ? { machine_id: deviceId() }
            : {}),
        });
        console.log(
          `ok ${name}: grant ${res.state}${res.capabilities?.length ? ` (${res.capabilities.join(", ")})` : ""}`,
        );
      },
    );
}
