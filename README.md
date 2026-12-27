# Broski

A self-hosted personal assistant written in [Blood](https://github.com/anomalyco/blood).
The [first milestone](https://github.com/altaywtf/broski/issues/2) is an offline lab.
The assistant is not ready for personal data or live accounts.

## Run the lab

Install [mise](https://mise.jdx.dev/), `ar` and Python 3.11+ with SQLite
3.37+. The lab targets these [Blood 0.0.25 platforms](https://github.com/anomalyco/blood/blob/v0.0.25/README.md):

- macOS 15+ on Apple Silicon with Xcode Command Line Tools.
- Linux with glibc 2.27+ and Clang 16+. Default x86-64 builds require
  Intel Haswell, AMD Zen or newer. Default arm64 builds require AWS
  Graviton2, Raspberry Pi 5 or newer. For older CPUs, set `BLOOD_CPU=generic`.

Review `mise.toml` before trusting it. Run once per checkout with network access:

```sh
mise trust
mise install
mise run setup
```

[SQLite setup](lab/setup_sqlite.py) checks the SQLite 3.55.0 archive against its
published SHA3-256 and builds a static library with FTS5 and mutexes.
`mise run setup` also installs the locked replay tools. Repeat setup after changing
the compiler, SQLite pin or replay lockfile.

Run `mise run verify` offline. It checks the Blood package, lint, unit tests,
isolated processes, SQLite recovery, work counts and receipt replay.

- `mise run lab` installs two copies in temporary directories. One worker
  answers while the other stalls. The driver checks stop and status after
  killing the worker, then verifies late answers stay stale after restart.
  It also checks malformed input and the frame limit.
- `mise run integrated` exercises [crash cuts and revocation](lab/integrated.md).
  The installed executable uses stdio and its own `broski.db`. Python
  supplies synthetic input and recording workers. Bun runs Tear separately.
- `mise run coordination` checks [multi-case intake](lab/coordination.py),
  including concurrent redelivery, a failed commit and a lost acknowledgment.

## Accept synthetic events

Start `broski --intake BINDING` in a private instance directory. The trusted
launcher selects the binding and connects one source to the private stdin
pipe. Possession of the pipe authenticates that source. Keep the launcher,
arguments and database under operator control. A binding name is public.
Never share the pipe between accounts or expose it as a network endpoint.

The first launch creates an empty `grants` table. The [offline fixture](lab/coordination.py)
provisions a synthetic source, account, principal and audience. Use a new
binding for each identity. Disable a grant with `enabled=0`. The first
accepted event pins the principal and audience for that source and account.
Changing either blocks further intake, including receipt lookup. The no-argument lab
protocol is separate and cannot submit intake events.

Send one JSON object per line. All seven fields are required. `deadline`
is an absolute Unix time in seconds. Start a case with `expected` set to
zero. Use the returned revision for the next change to that case.

```json
{"source":"pipe","account":"a","id":90,"case_id":1,"expected":0,"deadline":1900000000,"text":"check rain"}
```

`queued` means the receipt, revision, pending run, deadline and proposed
investigation committed together. Nothing dispatches in this mode.
SQLite serializes writers. If the write lock stays busy for 500 ms before
the transaction starts, `busy` means you can retry on the same pipe.
After `unavailable` or a missing reply, restart and resend the same event.
`duplicate` returns its original revision. IDs are unique per source and
account and may arrive out of order. `stale` means the case has a different
revision. A rejected event creates no work.

## Replay a receipt

Run `mise run replay` to exercise the packaged binary with [Tear](https://github.com/anomalyco/tear).
The intake model reopens the writer between deliveries and changes grant
availability. Its negative control deletes the proposed effect. Keep the
`intake:` prefix when replaying that model.

The original lab model uses the no-argument protocol.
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
  Run `verify` and `bench` outside any other `sandbox-exec` invocation.
  Nested launchers can exit with status 71.
  Compare binaries on the same machine with the same launcher.
