# Session helper

For `server.ts` and the OpenCode plugin test, see the [local package guide](../docs/opencode.md).
The Linux helper below runs alongside the standalone daemon.

Build on Linux with the [pinned Bun and Blood versions](../mise.toml), a C
compiler and the SQLite CLI (3.38 or later). Run from this directory:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check
bun run build
bun run launcher
(cd fixture && blood build -o /tmp/helper-test)
/tmp/helper-test controls
sudo unshare -mn /tmp/helper-test startup
sudo unshare -mn /tmp/helper-test turns
sudo unshare -mn /tmp/helper-test providers
sudo unshare -mn /tmp/helper-test markers
sudo unshare -mn /tmp/helper-test missing
sudo unshare -mn /tmp/helper-test drift
sudo unshare -mn /tmp/helper-test misroute
sudo unshare -mn /tmp/helper-test journal
sudo unshare -mn /tmp/helper-test auxiliary
```

From `helper/`, `bash ../.github/run-suites.sh helper` runs the same cases
in parallel after building the controls. The `auxiliary-quota` suite checks
successful calls and quota errors; `auxiliary-drift` checks model drift.
Both exercise compaction and generation in separate namespaces.

The [Blood fixture](fixture/README.md) copies `broski-helper` and its system
libraries into a fresh root, mounts procfs and runs as an unprivileged user.
Startup includes creating or reopening a session. The memory sample sums RSS
across the process tree until the first reply, so shared pages can count twice.
Never install the fault builds in `controls/`. Run them only in the disposable test root.

## Supervised storage

Build `broski-launcher` with a Linux x86-64 C compiler, static libc and
Ubuntu 24.04 kernel headers. Use the [installed-pair layout](../lab/pair/install.blood)
in a fresh root with trusted, service-read-only binaries and libraries.
The daemon starts `/broski-launcher /state INSTANCE --supervised` as an
unprivileged user. It requires three pipes. The launcher closes other
inherited descriptors, sets `no_new_privs`, installs [Landlock](https://docs.kernel.org/userspace-api/landlock.html)
and seccomp, then replaces itself with `/broski-helper` with an empty
environment. Never fall back to direct execution after a startup failure.

- Landlock ABI 3 covers truncation. The helper can create, rename and
  remove regular files and directories under `/state`. Use a dedicated
  tree without preexisting links or mounts to authority files.
- The helper executable and ELF loader have read and execute access.
  Install `ld-linux-x86-64.so.2` in `/lib64` or link it there to the
  same name in `/lib/x86_64-linux-gnu`. Both `/lib64` and `/lib` can
  point to their counterparts under `/usr`.
  The launcher grants read access to the four packaged libraries and
  synthetic `/etc/passwd`. It opens `/proc/net/dev` read-only on fd 3.
  The helper reads and closes it before opening state.
- Landlock leaves metadata such as known paths, file sizes, timestamps
  and link targets visible. Seccomp blocks path-based mode, ownership,
  timestamp and extended attribute changes, hard links and io_uring.
  The [pinned SDK patch](patches/opencode-core-2.6.7.patch) applies `0600`
  to SQLite files through a descriptor opened for writing under Landlock.
  Recheck this step on SDK updates.
  Keep sensitive data out of names and metadata. This boundary does not
  isolate CPU, memory, signals or networking. Keep the private PID,
  mount and loopback-only network namespaces.

The [storage fixture](../lab/pair/storage.blood) checks enforcement and
startup failure. Direct SDK tests below exercise the protocol alone.

## Daemon contract

Start `broski-helper /absolute/private/state instance` with an empty environment,
anonymous pipes for stdin and stdout, and no other inherited descriptors except
stderr. Keep networking disabled. Supply an owned mode `0700` directory with a
canonical path and trusted parents. Reserve it for one instance and one process
at a time. Reserve `instance.pending` for interrupted initialization. Keep the
daemon database elsewhere. Never pass credentials.

Send one UTF-8 JSON object per LF, at most 4096 bytes before LF. Drain replies
while writing. A protocol or startup error closes the pipes
and exits 1. EOF between frames closes the SDK scope and exits 0.

```json
{"v":1,"request":"r1","op":"create","instance":"demo","case":"c1","revision":1,"attempt":"a1","audience":"private","evidence":1}
```

The reply carries `v`, `request` and the SDK-generated `session`. To reopen it,
send `op: "resume"` with that `session`, a fresh request ID and the same
binding. IDs use ASCII letters, digits, `_` or `-` (1–128 characters, 64 for
the instance). Revision and evidence version are positive safe integers.
The helper compares the binding to SDK session metadata in `sessions.db`.
The daemon owns current revision and revocation checks. `create` is not
idempotent. Neither operation dispatches a prompt or grants authority.

## Synthetic turns

Add `--synthetic` only in a Linux network namespace with only loopback.
The [Blood daemon](../src/reasoning/supervisor.blood) uses `--supervised` for the same mode
with a startup `owned` frame. Keep `ownership.db` in place. The helper
holds an exclusive SQLite transaction across home cleanup and SDK use.
Use synthetic text only. Default mode accepts local `create` and `resume`
without provider or model fields.

The daemon must supply `"provider":"synthetic","model":"fixture"` or another
allowed pair on **every** synthetic frame. `synthetic` serves `fixture` and
`mini` on `127.0.0.1:18473`. `alternate` serves `fixture` on `127.0.0.1:18474`.
Both serve admission and inference. Set `autoTitle: true` on `create` to
exercise SDK title generation under the same selection.

Missing or changed selections return `rejected`. Keep the same pair across
restarts. For older unpinned turns use `synthetic/fixture` only for `status`,
`stop` and `reconcile`. Create a new session for a different selection.
An `unknown` event can carry `reason: "quota"` (HTTP 429) or `"unavailable"`
(other unsuccessful HTTP responses). A failed title request leaves the main
answer intact. The helper never selects a fallback.

1. Create a session for one case attempt. Send `prepare` with its binding and
   `session`. Save the returned `prompt` in daemon state before `dispatch`.
   Repeat `prepare` with the same binding to recover a lost reply before dispatch.
   All later requests include the binding, `session`, `prompt` and a fresh
   `request`. Match asynchronous events by request ID. The synthetic helper
   rejects a stale or missing session on that request and keeps serving others.
2. `dispatch` takes `text`. `accepted` means SDK admission. `answer` carries
   final text. `status` recovers that text until a newer attempt is prepared.
   After admission, `reserve` returns an `input`. Save it before `steer` with
   that `input` and `text`. Wait for admission before submitting another
   correction. Every submission enters the SDK with `resume: false`. Only
   the first prompt can start a turn, after a fresh phase check. The helper
   checks the session again before each model request leaves the process.
   In supervised mode every fetch, including a tool follow-up, first sends
   an `admit` event with the dispatch binding, SDK input ID, request kind
   and a one-use ticket. Blood rechecks the turn and both input snapshots
   before writing `permit` under the authority lock. The helper matches the
   binding, input and ticket, checks for cancellation and posts to the
   one-use route on [Blood's relay](../src/reasoning/relay.blood) at `127.0.0.1:18475`.
   Reserve this port for the supervised pair. The relay only serves
   `synthetic/fixture`. It rechecks authority and context under
   `BEGIN IMMEDIATE` at the first nonblocking write to the provider. After that
   write, interruption cannot prove non-delivery. A stop cancels pending
   admissions. A missing permit times out after 10 seconds.
3. After the daemon saves a stop, send `stop`. `stopping` fences the turn.
   `interrupt` reports the first SDK receipt. `cancelled` identifies each
   removed input. `idle` requires settled admissions, an empty inbox and
   inactive SDK execution. It leaves remote cessation unknown. A timeout,
   disconnect or `unknown` needs a fresh check. `status` reads the journal.
4. `proposal` names a synthetic `record` call. The daemon owns transport.
   After a crash inspect `status`, stop the old attempt and check the sink
   by prompt and call. Only then send `reconcile` with `call` and `receipt`.
   A new attempt for that case stays blocked until reconciliation. A stale
   request returns `rejected`. No operation retries an external action.

Keep `turns.db` and `sessions.db` together. The helper records IDs before
SDK submission and marks interrupted runs unknown on restart. It never
replays pending input. Keep exclusive ownership during recovery. Cleanup
requires the private `active-home` record to match the directory name,
device and inode. Unidentified directories stay untouched.

## SDK upgrade checks

- [SDK 2.6.7](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/sdk/src/internal/host.ts)
  defaults to an in-memory database. Keep the explicit path. The
  [Effect entry point](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/sdk/src/effect/opencode.ts)
  exposes direct session operations. Avoid its deprecated runtime overrides.
- Recheck [prompt admission and inbox cancellation](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/session.ts)
  and [interrupt behavior](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/execution.ts).
  The helper uses `experimental.session.wait` alongside `sessions.active`
  and `sessions.inbox.list`. Run all control builds on each SDK change.
- [Server options](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/server/src/options.ts)
  expose project and Claude discovery switches. The
  [core discovery code](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/config/discovery.ts)
  also reads system configuration. Refuse `/etc/opencode` before import.
  Use a fresh private home per launch and verify the SDK's config sources.
- The [core package](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/package.json)
  maps three optional runtime imports to disabled implementations for workerd.
  The build selects those implementations for Claude Agent and PTYs only.
  Recheck the mappings and marker controls on every upgrade.
