/** No CLI has ever checked in for this account: the inbox's first run, which
 *  offers the hosted assistant or the person's own machine. False until the
 *  user doc has synced. */
export function cliNeverConnected(
  user:
    | {
        cli_version?: unknown;
        daemon_last_seen?: unknown;
        last_heartbeat?: unknown;
      }
    | null
    | undefined,
): boolean {
  return (
    user != null &&
    !user.cli_version &&
    !user.daemon_last_seen &&
    !user.last_heartbeat
  );
}
