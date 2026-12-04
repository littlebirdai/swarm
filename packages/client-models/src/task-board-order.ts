import {
  TASK_STATUS_CATEGORIES,
  type TaskStatusCategory,
  type TeamTaskStatus,
} from "@codecast/tasks/statuses";

const BOARD_CATEGORY_ORDER: readonly TaskStatusCategory[] =
  TASK_STATUS_CATEGORIES;

/**
 * Kanban column order: pipeline category order, the team's own order within
 * each category, then the user's saved column order (status ids) on top. A
 * status the saved order predates joins its category's section wherever the
 * user put it; only a category with no column yet falls to pipeline position.
 */
export function boardOrderedStatuses(
  statuses: TeamTaskStatus[],
  savedOrder?: string[],
): TeamTaskStatus[] {
  const pipeIdx = (s: TeamTaskStatus) =>
    BOARD_CATEGORY_ORDER.indexOf(s.category);
  const base = [...statuses].sort((a, b) => pipeIdx(a) - pipeIdx(b));
  if (!savedOrder?.length) return base;
  const byId = new Map(base.map((s) => [s.id, s]));
  const result = savedOrder
    .map((id) => byId.get(id))
    .filter((s): s is TeamTaskStatus => !!s);
  const placed = new Set(result.map((s) => s.id));
  for (const s of base) {
    if (placed.has(s.id)) continue;
    const lastKin = result.findLastIndex((r) => r.category === s.category);
    if (lastKin >= 0) {
      result.splice(lastKin + 1, 0, s);
      continue;
    }
    const at = result.findIndex((r) => pipeIdx(r) > pipeIdx(s));
    result.splice(at < 0 ? result.length : at, 0, s);
  }
  return result;
}
