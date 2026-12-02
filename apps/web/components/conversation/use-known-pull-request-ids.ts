import { useMemo, useState } from "react";
import { knownPullRequestIds } from "../../lib/gitToolOutcome";
import type { Message, PullRequest } from "./types";

function sameMembers(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...b].every((id) => a.has(id));
}

export interface KnownPullRequestIdsInput {
  repository: string | null;
  messages: Message[];
  pullRequests: PullRequest[];
  linkedPullRequests: readonly unknown[];
  prRefs: ReadonlySet<string>;
}

export function useKnownPullRequestIds({
  repository,
  messages,
  pullRequests,
  linkedPullRequests,
  prRefs,
}: KnownPullRequestIdsInput): Set<string> {
  const raw = useMemo(
    () =>
      knownPullRequestIds(
        repository,
        messages as any,
        [...pullRequests, ...linkedPullRequests] as any,
        prRefs,
      ),
    [repository, messages, pullRequests, linkedPullRequests, prRefs],
  );
  const [stable, setStable] = useState(raw);
  if (stable !== raw && !sameMembers(stable, raw)) {
    setStable(raw);
    return raw;
  }
  return stable;
}
