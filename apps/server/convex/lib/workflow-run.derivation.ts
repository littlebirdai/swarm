export function workflowRunJoin(run: any) {
  if (!run)
    return {
      workflow_run_status: null,
      workflow_run_kind: null,
      workflow_run_name: null,
      workflow_run_agents_done: null,
      workflow_run_agents_total: null,
      workflow_run_activity: null,
      workflow_run_started_at: null,
    };
  const nodes: any[] = run.node_statuses ?? [];
  const runningNode = [...nodes]
    .reverse()
    .find((n: any) => n.status === "running");
  return {
    workflow_run_status: (run.status as string) ?? null,
    workflow_run_kind: (run.run_kind as string) ?? null,
    workflow_run_name: (run.workflow_name as string) ?? null,
    workflow_run_agents_done: nodes.filter((n: any) => n.status === "completed")
      .length as number | null,
    workflow_run_agents_total: (run.agent_count ?? (nodes.length || null)) as
      | number
      | null,
    workflow_run_activity: (runningNode?.activity ||
      runningNode?.label ||
      null) as string | null,
    workflow_run_started_at: (run.created_at as number) ?? null,
  };
}
