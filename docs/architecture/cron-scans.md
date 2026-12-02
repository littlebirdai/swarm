# Bounded cron scans

## Recent-message search mirror

The search mirror has one fixed 15-second Convex cron. Each due tick reads at most 400 source rows. A tick that finds work keeps the 15-second cadence. A tick that finds no work selects a 30-second cadence. There is no flag and no other batch path for the cron. The manual `advance` mutation accepts a batch of up to 1,000 rows for an operator.

The mirror records the due time when it starts a cadence or updates its cursor. During a quiet period, the stored due time anchors the recurring 30-second cadence. This lets later quiet ticks reuse that state. The idle due window starts half a tick early to absorb scheduler jitter. A tick outside that window reads the state and returns without writing. At the busy cadence, every tick runs. There is no separately scheduled drain chain.

The backoff reduces work per call. The cron still makes four calls per minute. To decrease the number of calls, change the cron interval and deploy.

## Activity rollup

The hourly activity sweep first scans heartbeats through the run's start time. It then scans heartbeats that moved past that time, up to the time when the first phase ended. The tail stops after four pages, then the sweep processes recently created accounts. A heartbeat beyond the tail cutoff or a row beyond the page cap is eligible on the next hourly run.

The sweep claims each account for its run before it processes any days. A failed day gets one retry through the Convex scheduler. The scheduled job records the account and day, so the retry does not repeat the user's other days.
