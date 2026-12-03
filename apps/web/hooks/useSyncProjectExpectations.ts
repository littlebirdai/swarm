// A project's expectations (the-line-model.md LM5; line-map.md LX3): the
// view expectations.forProject computes, stored under the project's Convex id
// so a panel paints from cache on the next visit. The feeder returns
// readiness only; surfaces read the store (useProjectExpectations).
import { useMemo } from "react";
import type { ProjectExpectationsRow } from "@codecast/line/expectation-views";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { entityIdArgs, useSyncCollection } from "./useSyncCollection";

const api = _api as any;

export type {
  ExpectationProposalView,
  ExpectationFinding,
  ExpectationLineUsage,
  ExpectationVersionView,
  ProjectExpectationsRow,
} from "@codecast/line/expectation-views";

const selectRow = (row: any) =>
  row?.project?.id ? [{ _id: row.project.id, ...row }] : [];

/** Feeder: one project's expectations. */
export function useSyncProjectExpectations(
  projectId: string | null | undefined,
) {
  return useSyncCollection(
    "projectExpectations",
    api.expectations.forProject,
    entityIdArgs("project_id", projectId ?? undefined),
    useMemo(() => ({ select: selectRow }), []),
  );
}

/** Reader: the expectations row for a project's Convex id. */
export function useProjectExpectations(
  projectId: string | null | undefined,
): ProjectExpectationsRow | undefined {
  return useInboxStore((s) =>
    projectId
      ? ((s as any).projectExpectations?.[projectId] as
          | ProjectExpectationsRow
          | undefined)
      : undefined,
  );
}
