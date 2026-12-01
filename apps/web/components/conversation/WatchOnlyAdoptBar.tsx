import { useRef, useState } from "react";
import { useMutation } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import {
  OWNED_RUNTIMES,
  type OwnedAgent,
} from "@codecast/agent-clients/executionBinding";
import { useWatchAdopt } from "../../hooks/use-watch-adopt";
import { ConsequentialSwitch } from "../consequential/ConsequentialSwitch";
import { Button } from "../ui/button";

export function WatchOnlyAdoptBar({
  conversationId,
}: {
  conversationId: Id<"conversations">;
}) {
  const options = useWatchAdopt(conversationId);
  const request = useMutation(api.sessionAdopt.requestAdopt);
  const dismiss = useMutation(api.sessionAdopt.dismissAdoptFailure);
  const [pending, setPending] = useState(false);
  const [submittedEpoch, setSubmittedEpoch] = useState<number>();
  const [error, setError] = useState<string>();
  const inFlight = useRef(false);
  const [selection, setSelection] = useState<OwnedAgent>();
  const state = options?.state;
  if (!state || state.phase === "owned") return null;

  const agents = options?.offeredOwnedAgents ?? [];
  const agent =
    agents.find((agent) => agent === state.targetAgent) ?? agents[0];
  const selected = selection && agents.includes(selection) ? selection : agent;
  const failed = state.phase === "adopt_failed";
  const busy =
    pending ||
    submittedEpoch === state.adoptEpoch ||
    state.phase === "adopt_requested" ||
    state.phase === "adopting";

  const submit = async (adopt: boolean) => {
    if (inFlight.current || (adopt && !selected)) return;
    inFlight.current = true;
    setPending(true);
    setError(undefined);
    try {
      const result =
        adopt && selected
          ? await request({
              conversation_id: conversationId,
              target_agent: selected,
              target_transport: OWNED_RUNTIMES[selected].transport,
              retry: failed,
            })
          : await dismiss({ conversation_id: conversationId });
      if (!result.ok) setError("Adoption unavailable");
      else if (adopt) setSubmittedEpoch(state.adoptEpoch);
    } catch {
      setError("Adoption unavailable");
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  const action = failed ? "Retry" : "Adopt";
  return (
    <div className="flex items-center gap-2 px-3 py-1 text-meta">
      <span role="status" className="text-sol-text-muted">
        {busy ? (
          <Button type="button" variant="ghost" size="sm" disabled>
            Adopting…
          </Button>
        ) : (
          "Watch-only"
        )}
      </span>
      {failed && !busy && (
        <span className="text-sol-red">{state.failureReason}</span>
      )}
      {error && (
        <span role="alert" className="text-sol-red">
          {error}
        </span>
      )}
      {selected && !busy && (
        <>
          {agents.length > 1 && (
            <select
              aria-label="Owned agent"
              value={selected}
              onChange={(event) => {
                const agent = agents.find(
                  (agent) => agent === event.currentTarget.value,
                );
                if (agent) setSelection(agent);
              }}
            >
              {agents.map((candidate) => (
                <option key={candidate} value={candidate}>
                  {candidate}
                </option>
              ))}
            </select>
          )}
          <ConsequentialSwitch
            on={false}
            label={action}
            onTurnOn={() => void submit(true)}
            onTurnOff={() => {}}
            ledger={{
              name: "Adopt session",
              subject: selected,
              shift: ["Watch-only", "Owned"],
              figures: [{ value: "1", label: "New owned session" }],
              rows: [
                { k: "Transcript", v: "Kept" },
                { k: "Agent", v: selected },
              ],
              stop: "Close session",
              confirm: "Confirm adoption",
              keep: "Cancel",
            }}
          />
        </>
      )}
      {failed && options?.canDismiss && !selected && !busy && (
        <Button type="button" size="sm" variant="ghost" disabled>
          Retry
        </Button>
      )}
      {failed && options?.canDismiss && !busy && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => void submit(false)}
        >
          Dismiss
        </Button>
      )}
    </div>
  );
}
