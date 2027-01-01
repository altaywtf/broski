# Installed OpenCode checks

Run [verify-companion](../../.agents/skills/verify-companion/SKILL.md) from
the checkout root on macOS with OpenCode at the version in [package.json](../package.json). For two existing trusted
archives, pass the candidate first:

```sh
bash packaging/verify-companion.sh CANDIDATE.tar.gz PREVIOUS.tar.gz
```

[companion.ts](companion.ts) runs OpenCode in disposable homes and checks
the first refresh against older store layouts, native tools, worker routing
and remote handoffs. Check the lead's transcript separately from receipts:
a lost acknowledgement must not trigger another send.

With a previous archive, [test-upgrade.sh](../../packaging/test-upgrade.sh)
switches the loader from old to new and back in one disposable home and
checks stored state. Without one, rollback remains unverified. Check the
candidate digest, final checksum and exit status before relying on the result.
