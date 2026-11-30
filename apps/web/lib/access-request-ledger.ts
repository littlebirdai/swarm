import type { SwitchLedger } from "../components/consequential/ConsequentialSwitch";

type Rung = "view" | "suggest" | "drive" | "type" | "owner";

export const RUNG_NAME: Record<Rung, string> = {
  view: "View",
  suggest: "Suggest",
  drive: "Drive",
  type: "Type",
  owner: "Owner",
};

const RUNG_POWER: Record<Rung, string> = {
  view: "Read the session",
  suggest: "Propose messages",
  drive: "Send and steer",
  type: "Type in the terminal",
  owner: "Everything",
};

export function grantLedger(request: {
  name: string;
  rung: Rung | null;
  requested_rung: Rung | null;
}): SwitchLedger {
  const asked = request.requested_rung ?? "drive";
  return {
    name: `Grant ${RUNG_NAME[asked]}`,
    subject: request.name,
    shift: request.rung ? [RUNG_NAME[request.rung], RUNG_NAME[asked]] : null,
    figures: [],
    rows: [
      { k: "Person", v: request.name },
      { k: "Can", v: RUNG_POWER[asked], tone: "warn" },
      ...(asked === "type"
        ? [
            { k: "Sees", v: "Your terminal screen" },
            {
              k: "Secrets",
              v: "Automatic hiding can miss secrets",
              tone: "warn" as const,
            },
          ]
        : []),
    ],
    stop: "Lower the rung",
    confirm: `Grant ${RUNG_NAME[asked]}`,
    keep: "Cancel",
  };
}
