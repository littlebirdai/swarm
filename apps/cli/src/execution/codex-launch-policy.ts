import {
  makeFunctionReference,
  type FunctionArgs,
  type FunctionReturnType,
} from "convex/server";
import type { api } from "../../../server/convex/_generated/api";
import type { SyncService } from "../syncService";
import { approvalLookupFailure } from "./approval-decision-client";
import { codexConfiguredMcpServers } from "./owned-launch-env";
import type { OwnedAccount } from "./provider-env";

type Input = FunctionArgs<typeof api.approvalDecisions.codexLaunchFacts>;
type Result = FunctionReturnType<typeof api.approvalDecisions.codexLaunchFacts>;
const launchFacts = makeFunctionReference<"query", Input, Result>(
  "approvalDecisions:codexLaunchFacts",
);

export async function codexLaunchPolicy(
  sync: SyncService,
  account: OwnedAccount,
  cwd: string,
  facts: { conversationId?: string; sessionId?: string },
) {
  const servers = codexConfiguredMcpServers(account, cwd);
  const launch = await sync.getClient().query(launchFacts, {
    api_token: sync.getApiToken() ?? "",
    cwd,
    conversation_id: facts.conversationId as Input["conversation_id"],
    session_id: facts.sessionId,
    servers,
  });
  if (!launch) throw new Error(approvalLookupFailure);
  const config = {
    ...(!launch.multi_agent && { "features.multi_agent": false }),
    ...(!launch.view_image && { "features.view_image": false }),
    ...Object.fromEntries(
      servers
        .filter((server) => !launch.mcp_enabled.includes(server))
        .map((server) => [
          `mcp_servers.${JSON.stringify(server)}.enabled`,
          false,
        ]),
    ),
  };
  const args = Object.keys(config).flatMap((key) => ["-c", `${key}=false`]);
  return { launch, args, config };
}
