# Broski

A self-hosted personal assistant written in [Blood](https://github.com/anomalyco/blood).
The [first milestone](https://github.com/altaywtf/broski/issues/2) is an offline lab.
The assistant is not ready for personal data or live accounts.

## Run the lab

Use macOS or Linux with [mise](https://mise.jdx.dev/), Clang, `ar` and
Python 3.11+ with SQLite 3.37+. Review `mise.toml` before trusting it.
Run this once per checkout with network access:

```sh
mise trust
mise install
mise run setup
```

[Setup](lab/setup_sqlite.py) checks the SQLite 3.55.0 archive against its
published SHA3-256 and builds a static library with FTS5 and mutexes.
It also installs the locked replay tools. Repeat setup after changing
the compiler, SQLite pin or replay lockfile.

Run `mise run verify` offline. It checks the Blood package, lint, unit tests,
isolated processes, SQLite recovery, work counts and receipt replay.

- `mise run lab` installs two copies in temporary directories. One worker
  answers while the other stalls. The driver checks disconnect, verified
  termination, late answers, malformed input and the frame limit.
- `mise run integrated` exercises [crash cuts and revocation](lab/integrated.md).
  The installed executable uses stdio and its own `broski.db`. Python
  supplies synthetic input and recording workers. Bun runs Tear separately.

## Replay a receipt

Run `mise run replay` to exercise the packaged binary with [Tear](https://github.com/anomalyco/tear).
Each trial uses one synthetic message and a fresh working directory.
Use a separate directory per instance. Message IDs must increase from
1 through 2⁶³−1. Intake commits the latest receipt and work together.
Repeating that ID returns `duplicate`, even after restart. Unsent work
reopens as `pending` and can resume with `wake`. An uncertain send reopens
as `hold` and blocks dispatch. Late completions return `stale`. The lab
checks process termination with OS caches intact. Power loss is untested.

If the receipt is invalid or a write fails, status reports `unavailable`.
The process refuses requests until you repair the fixture and restart it.

Tear reorders delivery, worker completion and `SIGKILL` followed by restart.
It checks the client responses, the worker's recorded requests and the ID
reported by the reopened process. The negative control deletes the SQLite
receipt row after the kill and checks that the work row survives. CI
requires Tear to shrink the failure to delivery and restart,
reproduce it twice and pass the same sequence with the receipt intact.

Use `mise run replay TOKEN` with the token printed for a failure.
Keep the `drop:` prefix to repeat the deletion. Remove it to test the intact database.
Exit codes: `0` passed, `1` failed, `2` unavailable (including invalid tokens).

## Benchmark the installed binary

`mise run verify` checks [work budgets](lab/bench/run.py) and exact stdio
responses in CI. Empty startup reads EOF. Intake accepts one synthetic message,
completes it and checks idle status. Restart includes intake, then reopens the
same directory, reads the receipt, repeats the message and checks idle status.
The repeated message must return `duplicate` without another request.
Controls corrupt captured frames, including duplicate JSON keys and non-LF
separators. They also check SIGTERM cleanup and compare measured CPU with
the CPU time a waited child reports for itself.

On a quiet machine, save the JSON report outside the checkout:

```sh
mise run bench > /tmp/calibration.json
mise run bench ./baseline ./candidate > /tmp/comparison.json
```

Tool versions describe the local environment. Set `BLOOD_CC` to select a
Clang executable. Unavailable versions appear as `null` in the report.

Calibration installs two copies of one build. It first expects no regression,
then holds the candidate's stdin open for 50 ms before sending input or EOF
on each launch. All three cases must detect the delay. A comparison exits 1
if the candidate loses at least 11 of 12 pairs in any case and its median
paired wall-time ratio is at least 1.15. Hosted CI skips timing decisions.

Each round checks both executables before alternating AB and BA. Each sample
uses fresh state. Wall time sums launch through process group exit for each
start. Installation, fixture preparation and response checks are outside the
timer. Invalid samples abort the run before it prints timings.

Use trusted offline builds only. Each launch starts a new session and process
group. Helpers must stay in that group and their parents must wait for them.
The driver checks the launch IDs, rejects leftover processes and kills the
group on interruption. `starts` counts Broski launches. `RUSAGE_CHILDREN`
reports aggregate user and system CPU, including waited descendants.

- Linux requires `/proc/thread-self/children` and child subreaper support.
  The driver adopts, kills and rejects abandoned descendants, including ones
  that changed sessions. It cannot observe every transient group change or
  count individual helpers already reaped by their parents.
- macOS supports single-process candidates only. `/usr/bin/sandbox-exec`
  denies child creation. Both wall and CPU measurements include this launcher.
  Compare binaries on the same machine with the same launcher.
