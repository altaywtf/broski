# Native SQLite lab

Use macOS or Linux, Clang, `ar`, Python 3.11+ with SQLite 3.37+ and
[mise](https://mise.jdx.dev/). Review the checkout before trusting it.
From the repository root:

```sh
mise trust
mise install
mise run setup
```

[Setup](setup_sqlite.py) verifies the SHA3-256 of the
[SQLite 3.55.0 amalgamation](https://www.sqlite.org/2026/sqlite-amalgamation-3550000.zip)
before extraction. It builds a static library with FTS5 and serialized
mutexes. Repeat setup on each host or after changing compilers.

Run `mise run integrated` offline for these scenarios alone.
`mise run verify` runs them alongside the work counts and Tear replay.

The [driver](integrated.py) copies the executable into an empty directory.
The application gets only `HOME` and pipes. Python runs the fixtures and
injects faults separately. Bun runs Tear during replay. The executable
opens `broski.db` itself. [Storage](../native/store.c) checks the SQLite
version, mutex build, WAL, FULL synchronization, foreign keys and macOS
`fullfsync` at open. After restart, `find` echoes the query ID for both
`hit` and `miss`. `receipt` returns the latest accepted message ID, or
zero before the first message.

## Crash cuts

Use one process and one synthetic source per directory. Only a missing
`broski.db` starts a new installation. Keep the directory intact: deleting
the database also removes the record of revocation. Existing empty files
and databases without the schema fail closed. The lab keeps only the
latest ID and work item. Message IDs increase from 1 through 2⁶³−1.
[Blood](../main.blood)
decides when to accept, dispatch, stop or reject a request.

- Intake commits the receipt, work and index together. `enqueue` stops
  here. Kill before `wake`: restart must show `pending`. A new `wake`
  can dispatch the saved body. A trigger also aborts the second write
  during normal `message` intake. The first commit must survive.
- Before writing `request`, the process records a possible send. Kill
  after the worker records it and withhold the completion. Restart must
  show `hold`. The other 99 deliveries must return `duplicate`. Check
  one request and one receipt. Negative controls overwrite the send
  state with idle after lost acknowledgement, stop and disconnect.
  Each must fail on reopen with the specific false idle response.
- `stop` cancels pending work immediately. After dispatch, `stop` and
  `disconnected` both return `hold`. Repeat with neither signal, kill
  both processes and omit the wake. Restart twice, reject late answers
  and refuse new work until the trusted driver reports `killed` for
  the matching ID. It must first verify `SIGKILL` and drain the worker
  pipe with no answer. The stdio driver is the only authority here.
  Process exit alone cannot establish a remote outcome.
- Revoke the only source before and after dispatch. Record all responses
  from revocation onward, including a late completion with the marker
  before and after restart. Check wake, lookup, unauthorized action and
  intake. Reject any disclosure of the synthetic marker. Revocation
  does not securely erase disk pages.
- Damage the database, hold a writer lock or corrupt the saved state.
  Require `unavailable` and a responsive status pipe. [Replay](replay/drop.py)
  deletes the receipt after `SIGKILL` and checks the separate work row.
  Also truncate a revoked database and try an empty SQLite schema.
  The same minimized sequence must pass with the receipt intact.

Local platform: macOS 27.3.1 arm64, Apple Clang 21, Blood 0.0.25 and
Python 3.15.3. These cuts exercise process termination with OS caches
intact. Power loss, real accounts, provider delivery and live cancellation
remain untested. Use fresh directories; there is no legacy file migration.
