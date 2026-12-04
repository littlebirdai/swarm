/**
 * The 8-char tab id from a `swarm browser` row's output, e.g.
 * "tab 4A2CDC7E — next: swarm browser snapshot". Last mention wins: when a
 * wedged tab was replaced mid-command, the later line names the tab the
 * command actually ended on. The bare word is required so recovery hints like
 * "swarm browser close --tab 4A2CDC7E" don't count as an acted-on tab.
 */
export function extractBrowserTabId(output: string): string | null {
  if (!output) return null;
  const clean = output.replace(/\x1b\[[0-9;]*m/g, "");
  const matches = [...clean.matchAll(/(?:^|[^-\w])tab ([0-9A-Fa-f]{8})\b/g)];
  return matches.length ? matches[matches.length - 1][1] : null;
}
