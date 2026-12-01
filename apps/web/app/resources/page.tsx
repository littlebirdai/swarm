// /resources: every machine you run, what it spends, and which sessions spend it.
import { useSearchParams } from "next/navigation";
import { AuthGuard } from "../../components/AuthGuard";
import { ResourceMonitor } from "../../components/resources/ResourceMonitor";
import { useResourceMonitor } from "../../hooks/useResourceMonitor";
import { useResourceActions } from "../../hooks/useResourceActions";

function ResourcesView() {
  const data = useResourceMonitor();
  const { actions, plans } = useResourceActions(
    data.sessions,
    data.plans,
    data.batches,
    data.now,
    data.rehearsals,
  );
  const params = useSearchParams();
  const offload = params.get("offload") ?? undefined;
  const machine = params.get("machine") ?? undefined;
  return (
    <div className="h-full min-h-0">
      <ResourceMonitor
        key={machine}
        machines={data.machines}
        sessions={data.sessions}
        ready={data.ready}
        now={data.now}
        plans={plans}
        runs={data.runs}
        actions={actions}
        openOffload={offload}
        openMachine={machine}
      />
    </div>
  );
}

export default function ResourcesPage() {
  return (
    <AuthGuard>
      <ResourcesView />
    </AuthGuard>
  );
}
