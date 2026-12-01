# Edge delivery

The routes accept JPEG, PNG, WebP, GIF, HEIC, and HEIF images up to 8 MiB per
blob. They omit deleted images if text or another image remains. Start returns
the surviving input if an image disappears after the permit. Use the input
from the start response when it is present.

An oversized or unsupported image, or a message with only deleted images,
ends a claimed attempt and records a rejection reason in queue history.
The next poll can take the next message. Started and ambiguous attempts
stay open for settlement. Their recovery permits contain the surviving
input, which can be empty. A retryable settlement can requeue the message.
The attachment checks then apply to its new claim.

Blob reads verify the permit and lease before and after the storage read.

A binding that receives an edge run lease requires an active lease for fenced
delivery writes. The legacy daemon cannot deliver on that binding, even after
release or expiry.

## Fenced prompt answers

Clients read cards through `permissions.getPendingPermissions` and answer by
card ID through `approvalDecisions.answer`. The server authenticates the
answerer, checks the current policy and lease, and queues the accepted answer
for the matching provider prompt.

`POST /edge/v1/commands.next` returns a `prompt_answer` with the expected run and
prompt ID, current lease fence, and answer with its actor. The same command
can be read again until `commands.result` acknowledges it or the prompt
settles. Stale runs, leases, and prompts cannot issue a command. The server
requires the session owner until turn baton authority is available.
