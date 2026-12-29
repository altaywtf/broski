# Storage comparison

Choose upstream SQLite with FTS5 for the next lab. Its `rebuild` command
recovered an empty external-content index from the restored events.
[Blood 0.0.25](https://github.com/anomalyco/blood/tree/v0.0.25/pkg/sql/sqlite)
returned `Error.Usage` and still matched zero rows. The lab pins that
difference. Both engines handled a transactional drop, recreate and
`INSERT ... SELECT`, with 23 hits after reopening. The [integrated lab](../integrated.md)
links upstream SQLite through a [native binding](../../native/store.c).

## Reproduce

Use Clang 18.1.3 or newer and the repo's Blood toolchain.
From the repository root, after reviewing and trusting `mise.toml`:

```sh
mise install
mise exec -- blood run lab/setup_sqlite.blood
work=$(mktemp -d)
curl -fLsS https://codeload.github.com/anomalyco/blood/tar.gz/5e39bf1df33b6f948a10ad29dc8060682bf0233d -o "$work/source.tgz"
mkdir "$work/src"
tar xzf "$work/source.tgz" -C "$work/src" --strip-components=1
mise exec -- sh lab/storage/build.sh "$work/src"
(cd lab/storage && mise exec -- blood run -- "$work/src/storage-probe")
```

Set `BLOOD_CC` to the Clang executable if needed. The build adds the driver
to a fresh v0.0.26 workspace for its `sql`, `sql.sqlite` and `bsqlite`
packages. It copies the pinned SQLite header and archive from `native/sqlite`
into the comparison package. Keep the executable for offline runs. Delete the
temporary workspace when finished. Each trial uses a fresh temporary directory
per engine. The workers receive only `HOME` and synthetic commands over pipes.
The upstream worker checks the linked SQLite version before opening the database.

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
  empty directory. Check all bodies and the claim there, then test both
  index recovery paths. This is a cold restore. The kills exercise process
  termination; OS caches remain alive. Power loss and torn writes are untested.

## Linux observations

The [original harness](https://github.com/altaywtf/broski/tree/018871b/lab/storage) ran both trials in the same order on Debian 12 x86-64: SQLite first, then
Blood. Each sample starts with another
writer holding the lock. Wait for one busy response (50 ms budget), release
the lock, retry once and wait for commit. Times include pipe round trips.
Each trial has 20 samples; percentiles use nearest rank. The forced wait
dominates the total. The fixed order and different worker runtimes prevent
a speed comparison between engines.

| Engine | Trial | Total p50 / p95 (ms) | After release p50 / p95 (ms) |
| --- | ---: | ---: | ---: |
| SQLite 3.40.1 | 1 | 51.912 / 52.226 | 0.980 / 1.168 |
| Blood 0.0.25 | 1 | 51.413 / 51.654 | 1.040 / 1.211 |
| SQLite 3.40.1 | 2 | 52.029 / 52.192 | 1.049 / 1.206 |
| Blood 0.0.25 | 2 | 51.440 / 51.981 | 1.064 / 1.484 |

Both passed the claim, recovery and restore checks.

## macOS observations

The [lab at dce0bbc](https://github.com/altaywtf/broski/tree/dce0bbcdf997b4ee6716a2cf7ec451667aa379bb/lab/storage)
also ran twice on macOS arm64 with Apple Clang 21, SQLite
3.55.0 and Blood 0.0.25.
Both engines read back WAL, FULL, foreign keys and `fullfsync=1`. They
reported one successful claim and zero changes on retry, recovered after
both cuts and restored the data. SQLite rebuilt the index with `rebuild`;
Blood returned `Error.Usage`. Manual recreation passed on both.
