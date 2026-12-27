# Native SQLite lab

Use macOS or Linux, Clang, `ar`, Python 3.11+ with SQLite 3.37+ and
[mise](https://mise.jdx.dev/). Review the checkout before trusting it.
From the repository root:

```sh
mise trust
mise install
python3 -I lab/setup_sqlite.py
mise run replay-setup
```

[Setup](setup_sqlite.py) verifies the SHA3-256 of the
[SQLite 3.55.0 amalgamation](https://www.sqlite.org/2026/sqlite-amalgamation-3550000.zip)
before extraction. It builds a static library with FTS5 and serialized
mutexes. Repeat setup on each host or after changing compilers.

Run offline:

```sh
mise run verify
mise exec -- python3 lab/integrated.py
```

The [driver](integrated.py) copies the executable into an empty directory.
The application gets only `HOME` and pipes. Python runs the fixtures and
injects faults separately. Bun runs Tear during replay. The executable
opens `broski.db` itself. [Storage](../native/store.c) checks the SQLite
version, mutex build, WAL, FULL synchronization, foreign keys and macOS
`fullfsync` at open. The driver checks FTS hits and misses after restart.

## Crash cuts

Use one process and one synthetic source per directory. The lab keeps
only the latest ID and work item. IDs increase. [Blood](../main.blood)
decides when to accept, dispatch, stop or reject a request.

- Intake commits the receipt, work and index together. `enqueue` stops
  here. Kill before `wake`: restart must show `pending`. A new `wake`
  can dispatch the saved body. A trigger also aborts the second write
  during normal `message` intake. The first commit must survive.
- Before writing `request`, the process records a possible send. Kill
  after the worker records it and withhold the completion. Restart must
  show `hold`. The other 99 deliveries must return `duplicate`. Check
  one request and one receipt. The negative control changes the send
  state to idle in SQLite and requires detection on reopen.
- Stall the worker. Check status and `stop` while it waits. Repeat
  without stopping, kill both processes and omit the disconnect.
  Reject the late answer and repeated wake in both cases. `stop`
  abandons work locally. It cannot undo a remote effect.
- Revoke the only source before dispatch. Reopen and record the output
  for wake, lookup, unauthorized action and intake. Reject any disclosure
  of the synthetic marker. Revocation does not securely erase disk pages.
- Damage the database, hold a writer lock or corrupt the saved state.
  Require `unavailable` and a responsive status pipe. [Replay](replay/drop.py)
  deletes the receipt after `SIGKILL` and checks the separate work row.
  The same minimized sequence must pass with the receipt intact.

Local platform: macOS 27.3.1 arm64, Apple Clang 21, Blood 0.0.25 and
Python 3.15.3. These cuts exercise process termination with OS caches
intact. Power loss, real accounts, provider delivery and live cancellation
remain untested. Use fresh directories; there is no legacy file migration.
