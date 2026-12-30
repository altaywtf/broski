# Storage recovery

Broski uses upstream SQLite with FTS5. This probe checks that the pinned
SQLite 3.55.0 library keeps committed work through a kill and restores search
from saved events. The [integrated lab](../integrated.md) checks the
application's own [native binding](../../native/store.c).

## Reproduce

Use Clang 18.1.3 or newer and the repo's Blood toolchain.
From the repository root, after reviewing and trusting `mise.toml`:

```sh
mise install
mise exec -- blood run lab/setup_sqlite.blood
mkdir -p lab/storage/sqlite
cp native/sqlite/sqlite3.h native/sqlite/libbroski_sqlite.a lab/storage/sqlite/
cd lab/storage
mise exec -- blood test
mise exec -- blood run
```

Set `BLOOD_CC` to the Clang executable if needed. The probe runs twice, each
time in a fresh temporary directory. The workers receive only `HOME` and
synthetic commands over pipes. Each worker checks the linked SQLite version
before opening the database.

## What the run checks

- Each writer sets and reads back WAL, `synchronous=2` (FULL),
  `foreign_keys=1` and, on macOS, `fullfsync=1`. An orphan insert must fail.
- Two processes contend for `BEGIN IMMEDIATE`. The first claims one job.
  The second must report busy and then update zero rows after the first commits.
  Removing `AND owner IS NULL` in a scratch copy produced `expected '0', got '1'`.
- Each intake commits an event and job together. The driver sends the same
  test marker immediately before or after commit, without a success response.
  The harness sends `SIGKILL` at the marker. A new process checks both tables
  by ID and retries only when both rows are absent. The harness checks the
  observed outcome against the selected cut, then repeats reconciliation.
- With all writers closed, copy the database and any remaining WAL to an
  empty directory. Check all bodies and the claim there. This is a cold
  restore. The kills exercise process termination; OS caches remain alive.
  Power loss and torn writes are untested.
- An empty external-content index must return all 23 events after FTS5
  `rebuild`. Clear it, then drop, recreate and refill it in one transaction.
  The refilled index must still match after reopening.

## Why upstream SQLite

Until December 2026 the same probe also ran against Blood's `sql.sqlite`.
It passed the claim, kill, restore and manual refill checks, but on Blood
0.0.27 FTS5 `rebuild` returned `Error.Usage` and matched zero rows.
Broski also uses `PRAGMA data_version` and `OR` in FTS5 queries.
Upstream tracks all three:

- [`rebuild` on external-content tables](https://github.com/anomalyco/blood/issues/11750)
- [`PRAGMA data_version`](https://github.com/anomalyco/blood/issues/9791)
- [`OR` in `MATCH`](https://github.com/anomalyco/blood/issues/4253)

Revisit the choice when they close. To rerun the comparison, follow the
README in the [lab at 39591d1](https://github.com/altaywtf/broski/tree/39591d1e08404e4cb8a29e65a43b5da0dc4763d7/lab/storage).
It pins the Blood source and records the Linux and macOS results.
