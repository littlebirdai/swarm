# SQLite worker ownership

The window resolves the token and reads the IndexedDB owner record under
`codecast-cache-owner`. The window checks the owner and the published epoch
again before it serves through an owner or a peer worker.

A rotation takes the source epoch lock after all windows on that epoch stop
their workers. The copy worker checks the entire file and rewrites the
scope cursor rows before the window publishes the new epoch. Copied epochs
retain the source lineage. An empty epoch starts a new lineage.

The connection reports account clears, attachment changes and stops to its
caller. The caller owns the flush buffer, memory cache and hydration. The
owner journal adapter takes the database and row decoders from the durable
journal. The reset adapter takes protected rows and pending edits from the
caller.

[Connection transitions](connection-machine.test.ts) cover the state machine.
[Cache traces](cache-traces.test.ts) exercise ownership, account changes,
journal writes and fallback through the storage binding.
[Rotation traces](cache-traces-rotation.test.ts) and [copy tests](opfs-copy.test.ts)
exercise quiescing, copy and publish.
