import { usePathname } from "next/navigation";
import { routeKeyGroups } from "../store/replication-key-groups";
import { useReplicatedKeyGroups } from "./use-replicated-key-groups";

export function useRouteKeyGroups(): void {
  useReplicatedKeyGroups(routeKeyGroups(usePathname()));
}
