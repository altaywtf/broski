---
name: verify-companion
description: Verify a Broski OpenCode companion change or upgrade on macOS. Exercise the packaged CLI and plugin, preserved stores, native tools, worker routing and remote handoffs.
---

## Run

Use macOS with the repository's mise tools, and OpenCode on `PATH` at the version in `plugin/package.json`.
From the checkout root, run `mise run verify-companion`. To verify rollback,
pass one or more trusted archives after `--`:

```sh
mise run verify-companion -- /path/to/previous.tar.gz
```

For an already built candidate, use `bash packaging/verify-companion.sh CANDIDATE.tar.gz PREVIOUS.tar.gz`.
Check the printed SHA-256 against the intended artifact. Save the revision,
digest, command and output outside Git. A pass requires exit zero and the
final checksum check. Without a previous archive, report rollback as unverified.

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

The [driver](../../../plugin/fixture/companion.ts) starts stock OpenCode in
disposable homes, uses loopback services and removes them on exit. It scripts
the model, credential provider and network faults. The status replay substitutes
the CLI refresh response for historical data shapes. No live account, provider
quality, production rollout or power-loss recovery is verified.
