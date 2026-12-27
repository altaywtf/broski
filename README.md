# Broski

A self-hosted personal assistant written in [Blood](https://github.com/anomalyco/blood).
The [first milestone](https://github.com/altaywtf/broski/issues/2) is an offline lab.
The assistant is not ready for personal data or live accounts.

## Run the lab

Use macOS or Linux with [mise](https://mise.jdx.dev/), Python 3.11+ and Clang.
Review `mise.toml` before trusting the checkout. Initial tool installation requires
network access. The lab runs offline after setup.

```sh
mise trust
mise install
mise run replay-setup
mise run lab
```

The driver installs the native binary in temporary directories. Two instances
receive the same request ID on separate pipes. One worker answers while the
other waits. The driver kills the waiting worker, reports the disconnect and
submits a late answer. The process must reject it and still answer status.

The driver supplies chat input and routes requests to recording workers.
It also checks malformed and oversized input.

## Replay a receipt

Run `mise run replay` to exercise the packaged binary with [Tear](https://github.com/anomalyco/tear).
Each trial uses one synthetic message and a fresh working directory.
The binary needs stdio and filesystem access. Use a separate directory per
instance: it replaces `receipt` there with the latest accepted ID before
emitting `request`. IDs must increase. Repeating the latest ID returns
`duplicate`, even after restart. A restart abandons pending work. A late
completion returns `stale`. This lab checks process crashes only. It does
not recover unfinished work or simulate power loss. A crash between saving
the ID and emitting `request` can leave the worker with no call. Retrying
that ID still returns `duplicate`.

If the receipt is invalid or a write fails, status reports `unavailable`.
The process refuses requests until you repair the fixture and restart it.

Tear reorders delivery, worker completion and `SIGKILL` followed by restart.
It checks the client responses, the worker's recorded requests and the ID
reported by the reopened process. The negative control deletes the receipt
after the kill. CI requires Tear to shrink the failure to delivery and restart,
reproduce it twice and pass the same sequence with the receipt intact.

Use `mise run replay TOKEN` with the token printed for a failure.
Keep the `drop:` prefix to repeat the deletion. Remove it to test the intact file.
Exit codes: `0` passed, `1` failed, `2` unavailable (including invalid tokens).
Run `mise run replay-setup` again when the Bun lockfile changes.

Run `mise run verify` to check the package, lint, run unit tests and exercise
the installed binary.

## Benchmark the installed binary

`mise run verify` checks [work budgets](lab/bench/run.py) and exact stdio
responses in CI. Empty startup reads EOF. Intake accepts one synthetic message,
completes it and checks idle status. Restart includes intake, then reopens the
same directory, reads the receipt, repeats the message and checks idle status.
The repeated message must return `duplicate` without another request.
Controls corrupt the captured frames and exercise waited and abandoned children.

On a quiet machine, save the JSON report outside the checkout:

```sh
mise run bench > /tmp/calibration.json
mise run bench ./baseline ./candidate > /tmp/comparison.json
```

Calibration installs two copies of one build. It first expects no regression,
then holds the candidate's stdin open for 50 ms before sending input or EOF
on each launch. All three cases must detect the delay. A comparison exits 1
if the candidate loses at least 11 of 12 pairs in any case and its median
paired wall-time ratio is at least 1.15. Hosted CI skips timing decisions.

Each round checks both executables before alternating AB and BA. Each sample
uses fresh state. Wall time sums launch through process group exit for each
start. Installation, fixture preparation and response checks are outside the
timer. Invalid samples abort the run before it prints timings.

Use executables whose helpers stay in the launch group and whose parents
wait for them. On macOS and Linux, `RUSAGE_CHILDREN` includes user and system
CPU for waited descendants. The driver rejects and kills remaining group
members. It cannot track detached sessions or count individual descendant
launches with this interface. `starts` counts launches of Broski.
