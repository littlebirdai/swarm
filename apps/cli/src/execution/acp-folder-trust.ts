import type { AcpProviderAgent } from "@codecast/provider-adapter";

export type AcpFolderTrust = (
  agent: AcpProviderAgent,
  cwd: string,
) => Promise<boolean>;

export const trustOwnedAcpFolder: AcpFolderTrust = async (agent, cwd) =>
  agent === "grok"
    ? (await import("../grokFolderTrust.js")).ensureGrokFolderTrusted(cwd)
    : (await import("../antigravityLocal.js")).ensureAntigravityFolderTrusted(
        cwd,
      );
