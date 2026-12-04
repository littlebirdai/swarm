/**
 * A host on swarm's account (provider "swarm", `swarm cloud`): the EC2
 * calls the host code makes (describe, start, stop) go to the backend's
 * /cli/swarm/env-machine route, since this laptop holds no AWS keys for that
 * account. Synchronous, like the aws CLI calls they stand in for, and the
 * describe answer has describe-instances' shape.
 */

import { spawnSync } from "../../proc.js";
import {
  readAuthConfig,
  defaultConfigDir,
} from "../../config/readAuthConfig.js";
import { resolveSiteUrl } from "../../config/types.js";
import { ec2HourlyUsd, ec2Inspection, ec2State } from "./aws.js";
import type { HostProvider } from "./types.js";

export const SWARM_MACHINE_PATH = "/cli/swarm/env-machine";

export type SwarmMachineOp = "request" | "describe" | "start" | "stop";

export class SwarmMachineError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "SwarmMachineError";
  }
}

export interface SwarmMachineDeps {
  config?: { auth_token?: string; convex_url?: string } | null;
  post?: (url: string, body: string) => { status: number; text: string };
}

function curlPost(url: string, body: string): { status: number; text: string } {
  const r = spawnSync(
    "curl",
    [
      "-sS",
      "--max-time",
      "90",
      "-X",
      "POST",
      "-H",
      "Content-Type: application/json",
      "--data-binary",
      "@-",
      "-w",
      "\n%{http_code}",
      url,
    ],
    {
      input: body,
      encoding: "utf-8",
      timeout: 100_000,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  if (r.status !== 0)
    throw new SwarmMachineError(
      `could not reach swarm (${(r.stderr ?? "").trim().split("\n").pop() || `curl exit ${r.status}`})`,
    );
  const out = r.stdout ?? "";
  const nl = out.lastIndexOf("\n");
  return { status: Number(out.slice(nl + 1)), text: out.slice(0, nl) };
}

/** One call to the route for this laptop's machine. Throws with the backend's reason. */
export function swarmMachine(
  op: SwarmMachineOp,
  extra: { ssh_public_key?: string } = {},
  deps: SwarmMachineDeps = {},
): any {
  const config =
    deps.config === undefined
      ? readAuthConfig(defaultConfigDir())
      : deps.config;
  if (!config?.auth_token || !config.convex_url)
    throw new SwarmMachineError("not signed in to swarm: swarm login");
  const url = `${resolveSiteUrl(config)}${SWARM_MACHINE_PATH}`;
  const { status, text } = (deps.post ?? curlPost)(
    url,
    JSON.stringify({ api_token: config.auth_token, op, ...extra }),
  );
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    throw new SwarmMachineError(
      `swarm answered ${status} with no JSON`,
      status,
    );
  }
  if (status >= 400 || body?.error)
    throw new SwarmMachineError(
      body?.error ?? `swarm answered ${status}`,
      status,
    );
  return body;
}

function swarmDescribe(): any {
  return swarmMachine("describe")?.Reservations?.[0]?.Instances?.[0];
}

export const swarmProvider: HostProvider = {
  images: false,
  clones: false,
  resizes: false,
  macOnly: false,
  display: true,
  systemd: true,
  describe: swarmDescribe,
  hourlyUsd: ec2HourlyUsd,
  state: () => ec2State(swarmDescribe()),
  inspect() {
    const inst = swarmDescribe();
    return inst ? ec2Inspection(inst) : { state: "missing" };
  },
  stop() {
    swarmMachine("stop");
  },
  async start(host, hooks) {
    const { bootEc2 } = await import("./ec2Start.js");
    return bootEc2(
      host,
      {
        describe: swarmDescribe,
        start: () => {
          swarmMachine("start");
        },
        healSecurityGroup: false,
      },
      hooks,
    );
  },
};
