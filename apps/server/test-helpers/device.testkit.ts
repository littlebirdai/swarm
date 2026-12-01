import type { WithoutSystemFields } from "convex/server";
import {
  workerHealthFields,
  type WorkerHealthFields,
} from "@codecast/machines/worker-health";
import type { Doc } from "../convex/_generated/dataModel";
import type { DatabaseWriter } from "../convex/_generated/server";

export function insertDevice(
  db: Pick<DatabaseWriter, "insert">,
  fields: Omit<WithoutSystemFields<Doc<"devices">>, keyof WorkerHealthFields> &
    Partial<WorkerHealthFields>,
) {
  return db.insert("devices", { ...workerHealthFields(), ...fields });
}
