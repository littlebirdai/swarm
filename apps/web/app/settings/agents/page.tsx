import { useCurrentUser } from "../../../hooks/useCurrentUser";
import { useInboxStore } from "../../../store/inboxStore";
import { useState } from "react";
import { Pin, SlidersHorizontal } from "lucide-react";
import {
  AGENT_CLIENTS,
  isHostedAgentType,
  type AgentClientId,
} from "@codecast/agent-clients/agentClients";
import { usePinnedAgentIds } from "../../../hooks/usePinnedAgents";
import { NewSessionDefaultsSection } from "../../../components/settings/NewSessionDefaults";
import { AgentTypeIcon } from "../../../components/AgentTypeIcon";
import { Switch } from "../../../components/ui/switch";
import { Button } from "../../../components/ui/button";
import { Input } from "../../../components/ui/input";
import {
  SettingsPanel,
  SettingsRow,
  SettingsSection,
} from "../../../components/settings/ui";
import { toast } from "sonner";

export default function AgentsPage() {
  const { user } = useCurrentUser();
  const defaultParams = user?.agent_default_params;

  const updateDefaultParams = (args: {
    agent: string;
    params: Record<string, string>;
  }) => {
    useInboxStore.getState().setAgentDefaultParams(args.agent, args.params);
  };

  return (
    <SettingsPanel>
      <NewSessionDefaultsSection />
      <PinnedAgentsSection />

      <SettingsSection
        title="Default Parameters"
        icon={SlidersHorizontal}
        description="Set default CLI flags for each agent. These are passed as --flag value when sessions start."
      >
        <AgentParams
          name="Claude Code"
          agent="claude"
          params={defaultParams?.claude}
          onUpdate={updateDefaultParams}
        />
        <AgentParams
          name="Codex"
          agent="codex"
          params={defaultParams?.codex}
          onUpdate={updateDefaultParams}
        />
        <AgentParams
          name="Gemini"
          agent="gemini"
          params={defaultParams?.gemini}
          onUpdate={updateDefaultParams}
        />
        <AgentParams
          name="Cursor"
          agent="cursor"
          params={defaultParams?.cursor}
          onUpdate={updateDefaultParams}
        />
        <AgentParams
          name="Muse Spark"
          agent="muse"
          params={defaultParams?.muse}
          onUpdate={updateDefaultParams}
        />
      </SettingsSection>
    </SettingsPanel>
  );
}

/** Which agents the pickers offer. Every supported agent stays launchable from
 *  the CLI; an unpinned one still shows on a session already running it. */
function PinnedAgentsSection() {
  const pinned = usePinnedAgentIds();
  const clients = Object.values(AGENT_CLIENTS);
  const toggle = (id: AgentClientId, on: boolean) => {
    const next = clients
      .map((d) => d.id)
      .filter((x) => (x === id ? on : pinned.includes(x)));
    useInboxStore.getState().setPinnedAgents(next);
  };
  return (
    <SettingsSection
      title="Pinned agents"
      icon={Pin}
      description="The agents offered when you start, switch, fork or hand off a session. Unpinned agents stay available from the CLI."
    >
      {clients.map((d) => {
        const on = pinned.includes(d.id);
        // Switch, fork and hand-off offer local agents only, so the last
        // pinned LOCAL agent stays pinned; the hosted assistant never counts.
        const last =
          on &&
          !isHostedAgentType(d.id) &&
          pinned.filter((id) => !isHostedAgentType(id)).length === 1;
        return (
          <SettingsRow
            key={d.id}
            label={
              <span className="flex items-center gap-2">
                <AgentTypeIcon agentType={d.convexId} className="h-4 w-4" />
                {d.displayName}
              </span>
            }
            description={
              last ? "At least one local agent stays pinned." : undefined
            }
          >
            <Switch
              checked={on}
              disabled={last}
              onCheckedChange={(v) => toggle(d.id, v)}
              aria-label={`Pin ${d.displayName}`}
            />
          </SettingsRow>
        );
      })}
    </SettingsSection>
  );
}

function AgentParams({
  name,
  agent,
  params,
  onUpdate,
}: {
  name: string;
  agent: "claude" | "codex" | "gemini" | "cursor" | "muse";
  params?: Record<string, string>;
  onUpdate: (args: { agent: string; params: Record<string, string> }) => void;
}) {
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");

  const entries = Object.entries(params ?? {});

  const handleAdd = () => {
    if (!newKey.trim() || !newValue.trim()) return;
    const key = newKey.replace(/^--/, "").trim();
    onUpdate({ agent, params: { ...(params ?? {}), [key]: newValue.trim() } });
    setNewKey("");
    setNewValue("");
  };

  const handleDelete = (key: string) => {
    const updated = { ...(params ?? {}) };
    delete updated[key];
    onUpdate({ agent, params: updated });
  };

  return (
    <div className="px-4 py-3.5 sm:px-5">
      <h3 className="text-sm font-semibold text-sol-text mb-2">{name}</h3>
      {entries.length > 0 ? (
        <div className="space-y-1 mb-2">
          {entries.map(([k, v]) => (
            <div key={k} className="flex items-center gap-2 text-sm font-mono">
              <span className="text-sol-text-muted">--{k}</span>
              <span className="text-sol-text">{v}</span>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => handleDelete(k)}
                className="ml-auto h-6 px-2 text-xs text-sol-red hover:text-sol-red/80"
              >
                remove
              </Button>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-xs text-sol-text-muted mb-2">No default params</p>
      )}
      <div className="flex gap-2 items-center">
        <Input
          type="text"
          placeholder="--flag"
          value={newKey}
          onChange={(e) => setNewKey(e.target.value)}
          className="h-8 w-32 font-mono text-sm bg-sol-bg-alt border-sol-border text-sol-text"
        />
        <Input
          type="text"
          placeholder="value"
          value={newValue}
          onChange={(e) => setNewValue(e.target.value)}
          className="h-8 w-40 font-mono text-sm bg-sol-bg-alt border-sol-border text-sol-text"
          onKeyDown={(e) => e.key === "Enter" && handleAdd()}
        />
        <Button size="sm" onClick={handleAdd} variant="cyan" className="h-8">
          Add
        </Button>
      </div>
    </div>
  );
}
