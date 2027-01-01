---
name: verify-companion
description: Use on macOS to verify a packaged Broski change, upgrade or rollback in OpenCode.
---

## Run

Follow the [installed package checks](../../../docs/lab.md#verify-the-installed-package), including both digest checks.
Save the revision, digest, command and output outside Git.
Without a previous archive, report rollback as unverified.

## Interpret failures

- **Upgrade:** run the first refresh before a read can repair the schema.
  Compare assignments, holds, identities, receipts and model preferences
  after both loader changes. Stop on a mismatch.
- **Recovery:** the adopted session must still answer, use permitted tools
  and resume an existing worker on its saved model. A new worker cannot
  stand in for a failed follow-up.
- **Handoff:** count requests and inspect the lead's transcript separately
  from the store. A lost acknowledgement must not cause another send.
  A receipt, a completed tool call and an owner-verified outcome are distinct.

For a negative control, run `bash packaging/verify-companion.sh OLD.tar.gz`
with an archive built at `13d820a`. Expect `Snapshot unavailable` after the
fixture removes older schema columns. An install error proves nothing.

## Scope

Report only [what the fixtures prove](../../../plugin/fixture/README.md).
