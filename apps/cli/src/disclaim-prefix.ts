import { buildDisclaimShellPrefix } from "./disclaim.js";
import { resolveCastInvocation } from "./castInvocation.js";

/** Shell prefix routing an agent launch through `cast _disclaimed --` so the
 *  agent becomes TCC self-responsible (see disclaim.ts). "" off-macOS or when
 *  CODECAST_NO_DISCLAIM=1. */
export function disclaimPrefix(): string {
  const { cmd, prefixArgs } = resolveCastInvocation();
  return buildDisclaimShellPrefix([cmd, ...prefixArgs].join(" "));
}

/** disclaimPrefix as argv, for a launch that execs without a shell (the Claude SDK host's claude). */
export function disclaimArgv(): string[] {
  const { cmd, prefixArgs } = resolveCastInvocation();
  return buildDisclaimShellPrefix(cmd)
    ? [cmd, ...prefixArgs, "_disclaimed", "--"]
    : [];
}
