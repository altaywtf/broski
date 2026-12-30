# Broski lab

For the OpenCode plugin, run the [isolated restart test](opencode.md#verify-locally).
The standalone lab below uses synthetic data in a fresh directory for each
test. For an interactive session, follow the [terminal guide](cli.md).

## Run the lab

Install [mise](https://mise.jdx.dev/), `curl`, `unzip`, `ar`, OpenSSL 3+ and
libcurl 7.80+ with HTTPS. Install development headers for both libraries.
On Apple Silicon use Homebrew's default prefix. Put OpenSSL 3+ on `PATH`
for test certificate generation. After initialization, `broski doctor` checks
the loaded libcurl version, TLS backend, HTTPS support and registration of
the pre-request callback without connecting or taking the polling lock.
Its exit status still describes the local instance. The loopback polling
tests separately reject a mismatched hostname and an untrusted chain.
The lab targets these [Blood 0.0.27 platforms](https://github.com/anomalyco/blood/blob/v0.0.27/README.md):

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

[SQLite setup](../lab/setup_sqlite.blood) checks the SQLite 3.55.0 archive against its
published SHA3-256 and builds a static library with FTS5 and mutexes.
`mise run setup` also fetches Blood's locked `time` package, the lab subscriber's
dependencies and the replay tools. Install system `tzdata` for named zones.
Repeat setup after changing the compiler, SQLite pin or a lockfile.

## Verify the build

Run `mise run verify` offline. It checks the Blood package, lint, unit tests,
isolated processes, SQLite recovery, work counts and receipt replay.

On Linux, run `mise run live-cases` separately after setup. It installs the
locked helper dependencies and builds the real `broski-talk` transport.
The [driver](../lab/native/terminal/installed_live.blood) sets a temporary home and
registers a loopback stand-in for OpenCode. It checks the requests that reach
that service, including after a daemon crash. No login is needed. Closing
the local connection does not establish that a provider stopped generating.

- `mise run lab` installs two copies in temporary directories. One worker
  answers while the other stalls. The driver checks stop and status after
  killing the worker, then verifies late answers stay stale after restart.
  It also checks malformed input and the frame limit.
- `mise run integrated` exercises [crash cuts and revocation](../lab/integrated.md).
  The installed executable uses stdio and its own `broski.db`. Blood
  supplies synthetic input and recording workers. Bun runs Tear separately.
- `mise run coordination` checks [multi-case intake](../lab/native/coordination/intake.blood),
  including concurrent redelivery, a failed commit and a lost acknowledgment.
- `mise run poll` checks [synthetic private intake](../lab/native/telegram/poll.blood)
  over loopback HTTPS. `mise run replay` also varies [poll order](../lab/replay/poll.tear.ts).
- `mise run recovery` runs the [daemon crash tests](../lab/native/coordination/recovery.blood) with
  a separate recording receiver. It times admission, persistence and
  confirmed cessation from the same stop command.

## Follow one synthetic case over MCP

After `mise run verify`, repeat the wire checks with `lab/native/lab resources`
and the [subscriber](../lab/subscriber/main.blood) with
`lab/native/lab subscriber lab/native/subscriber`. The fixture installs Broski
in a temporary directory and pairs two synthetic clients. The subscriber uses
Blood's own `mcp.client` and `mcp.process` packages without caching. Only the
lab client depends on them. Setup fetches the [locked sources](../lab/subscriber/package.lock).
Later builds work offline.

`--mcp-test REFERENCE` exposes one `broski://progress/REFERENCE` over stdio.
It uses the terminal's local authority and explicit progress share. It is a
test interface for a trusted local client. It grants no separate session
identity. Each read requests the five `follow` fields from the daemon and
checks both grant generations again before writing. A changed grant ends
the connection. A slow reader can lose the connection and must refresh.

The fixture uses MCP 2026-07-28. It acknowledges the allowed URI, samples
current progress about every 100 ms while listening and sends URI-only
notifications. Intermediate changes can coalesce. The [wire fixture](../lab/native/integrations/subscriber.blood)
counts the subscriber's requests. It holds a read while the case changes,
repeats a notification and sends one for a different stream. The subscriber
refreshes after acknowledgement and counts distinct revisions separately from
callbacks. The driver edits the case between processes, then revokes the share
while the subscriber listens. That stream ends and the subscriber exits with an
error. A separate client reads before and after an edit without subscribing.
These are client reads; internal daemon checks are separate. Neither path
starts inference.

## Review a bundled extension

Inspect one version from the terminal before granting access:

```sh
printf '%s\n' 'inspect checklist 2' | broski extension
printf '%s\n' 'enable checklist 2 with checklist and checklist_record' | broski extension REFERENCE
```

Replace `REFERENCE` with the value from inspection. Inspect again after
a change, restart or lost reply. The response shows the requested version
and its access alongside the selected version and its state. The
[catalog](../helper/catalog.ts) lists the bundled choices.
Chat cannot install code from a path or URL.

Run `daemon --synthetic` in the installed Linux lab to load the selection.
Changing the configuration retires that helper. Restart to use the new
selection. Private polling runs without these terminal extensions.

The brief skill adds instructions to a prompt. Checklist 1 lists fields to
review. Version 2 can also propose a recording. The trusted launcher must
approve each recording separately. Version 3 is a lab plugin that exports
a newer API. On startup the helper reads its API version, skips activation
and reports the rejection to Blood. Inspect it and send `roll back checklist` with the new reference
to select the previous compatible version with access disabled.
`disable checklist` keeps the selection. `remove checklist` clears it.
Neither operation clears unresolved transport evidence.

To add a bundled extension, review its self-contained source and register
the loader, version, SHA-256 and requested tools in `helper/catalog.ts`.
Run `bun build.ts --catalog` in `helper` to regenerate Blood's catalog.
Packaging checks the source bytes and rejects a stale catalog. Blood
pins the reviewed entry and terminal grant generation. A plugin may
propose the existing recording action for separate approval. A different
external action needs its own authority and receiver contract.

## Choose one offline OpenCode session

The installed `chosen` scenario runs a second OpenCode client inside the
Linux lab. It uses its own database, has no provider access and reopens
the session between commands. The reasoning helper stays separate.

The terminal owner links one SDK session to the paired private chat by
confirming `share status and allow private stop`. The trusted lab adapter
passes session and message IDs to `--session-test`. It submits the
investigation, returns the question to that session and forwards the
answer. Blood records the answer and starts work in one transaction.

The paired chat can ask `/case status REFERENCE 1` or send
`/case stop REFERENCE 1`. Both require the current link and grants.
The reply contains progress for revision 1. The original messages and
model output stay out of the chat. A saved stop can still report unknown
remote cessation after restart. Removing the link ends access through the
adapter and retains the case, stop and evidence.

After restarting the dispatcher and reopening the SDK session, the lab
starts a fresh private poller. The first batch repeats the last stop and
asks for status. Only the new status request gets a reply. Both clients
must see the same reference, revision and uncertainty about remote
cessation. A status request after unlinking must produce no reply.

### Advisory notes between sessions

The owner can opt an independent session into comparisons with one linked
source. The offline launcher supplies task keys. `watch TARGET SOURCE`
takes the target's task and one prerequisite separated by a space (`-`
for none). `offer SOURCE TARGET` supplies the source task. These are
`--session-test` operations. An exact task match indicates duplicate work.
A match with the prerequisite indicates a dependency. An unrelated offer
ends after the comparison.

For a match the SDK client requests `note TARGET SOURCE`. Blood checks
the watch, linked grants and original revision under the writer lock.
The authorized handoff is the daemon's socket write to the trusted client.
`unwatch TARGET SOURCE`, correction and removal block later reads.
They cannot recall an already handed-off note, including one the SDK is
still storing. The client admits the source reference, revision and
relationship with a stable message ID. No conversation text crosses
sessions. Notes grant no authority over either task.

The installed `chosen` scenario counts comparisons and note reads per
event, excluding opt-in and deliberate replay. It checks the SDK inbox
and message history, forks after admission and checks provider traffic.

This exercise trusts the local launcher to identify the SDK session.
It covers one investigation per link and uses synthetic accounts only.

## Accept synthetic events

Start `broski --intake BINDING` in a private instance directory. The trusted
launcher selects the binding and connects one source to the private stdin
pipe. Possession of the pipe authenticates that source. Keep the launcher,
arguments and database under operator control. A binding name is public.
Never share the pipe between accounts or expose it as a network endpoint.

The first launch creates an empty `grants` table. The [offline fixture](../lab/native/coordination/intake.blood)
provisions a synthetic source, account, principal and audience. Use a new
binding for each identity. The launcher may provision an enabled grant on
an open pipe only when both the binding and the source/account pair are
new. Disable a grant with `enabled=0`. After changing,
replacing or re-enabling a grant, open a fresh pipe. A pipe opened while
disabled stays unauthorized after re-enabling. The first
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

### Synthetic incident source

`lab/native/lab incidents` runs a separate monitor with its own alarm
journal. It records a required alarm while the assistant is down, then
replays the event after restart. This lab uses no live services.

The dedicated `incident` grant uses the same intake envelope. Its `text`
is a JSON string containing an object with `level` (`routine`, `warning`,
`critical` or `recovered`) and a nonempty `detail`. Use a stable case ID,
the last committed revision in `expected` and increasing event IDs within
each incident. Gaps are allowed. A late event cannot roll back a recovery.
A retry must match the original case, prior revision, text, deadline and
grant generation. A conflicting reuse returns `conflict`.

Observations alone never authorize inference or delivery. The native test
advances a controlled clock past a separate reminder. The Linux `due` suite
kills the helper, collects updates and checks that the daemon queues an
unrelated reminder automatically before restart. It counts requests at the
synthetic provider through restart and a one-second idle window.

### Idle summary comparison

Run `lab/native/lab summaries` after `mise run lab-build`. Two fresh
installations receive the same outage, correction and five decisions.
Both use the installed intake and scoped reader. A second account has
its own matching report. Its reader must see the marker and the first
account must never receive it.

The lab simulates two idle opportunities. When enabled, a deterministic
provider extracts the region. The lab reuses that summary only while the
entire retrieval response matches. The first query after correction must
use fresh evidence before the next idle opportunity. A fixture token is
one whitespace-delimited word, including the operation and response.

CPU includes the harness, intake and reaped readers after the private
control. Database growth counts allocated SQLite pages. Peak cache bytes
count the retained serialized response and summary, excluding allocator
overhead. One fixed-order run cannot establish a CPU advantage. This
experiment leaves the runtime unchanged and measures no live model costs.

### Private incident exercise

The installed Linux `due` suite starts a fresh instance and pairs the
loopback chat. The chat submits an outage twice, corrects the region while
the first investigation stalls, then removes `/think` while the replacement
stalls. The terminal follows the same reference without reading the report.
The exercise checks both local interrupts and keeps remote cessation unknown.

After restart, a new dispatcher retains the original report, correction and
withdrawal. An unrelated request receives one confirmed reply through the
private sink. A second restart checks for replay. The single duration includes
daemon startup, synthetic inference, delivery and the confirmation read.
After the terminal dispatcher exits, the trusted private control pipe
checks who acts next. The withdrawn revision has no attempt and requires
operator approval. The confirmed reply needs no further action. The
terminal's shared progress view stays unchanged.
The `chosen` scenario separately exercises explicit status and stop from
the private chat on a linked SDK session. That link grants no editing rights.

### Complete reply latency

`sudo /tmp/installed-pair complete` measures 20 synthetic private requests
on Linux. Pair once and keep the manual poller, provider and receiver alive.
For each request, start the clock before launching a fresh daemon and helper.
Poll one message over loopback HTTPS, run a new SDK session, confirm the
reply at the local sink and stop timing when the journal shows confirmation.
The fixture checks the audience, attempt, revision and full reply body.

The reported p95 is the 19th sorted duration. It includes fixture overhead
and the delay before the journal read. It excludes pairing, installation
and shutdown. The instance accumulates history and the OS may cache files.
Any missing, duplicate or unexpected reply fails the run. This measurement
is separate from the stalled-model workload and live provider latency.

### Incident notifications

The trusted offline launcher uses `watch_incident` on the unpaired control
pipe for one case. Specify its event ID, revision, original audience in
`destination`, attempt zero and empty `text`. `quiet_incident` withdraws
that permission. An intake grant alone cannot enable notifications.

An authorized local refresh can finish before the owner requests a notice.
The latest warning or recovery remains eligible under the same watch until
stop, supersession or loss of authority. Sending the notice leaves the
refresh complete. Older plain-text observations remain in the journal
without contributing a severity to alert cycles or history lookups.

For each observation the launcher requests `notice` with the same fields.
The dispatcher returns an initial warning and one escalation per incident
until recovery. A downgrade stays quiet. Recovery requires a complete
alert handoff under the current watch. Routine observations, unrelated cases
and repeated stages stay silent. Only the case, revision, instance, audience
and level are handed off. The monitor still records every required alarm.

Before writing to the launcher, the dispatcher commits a hold and rechecks
the watch, grant, case revision and stop state. An uncertain write keeps
the hold across restart. The lab counts received frames, not end-user reads.

If the dispatcher exits after writing a complete notice but before saving
the handoff, the trusted launcher can return `confirm_notice` after restart.
Use the new owner, original event, revision and destination, the opaque
receipt from the frame's `attempt` field and empty `text`. Only the original watch
can accept it. Retry the recovery check after confirmation. Without a
complete frame, leave the hold unresolved and never replay the warning.

### Upgrade and roll back an incident database

Build the earlier daemon in a separate trusted checkout of
`472d06e0c6698dab3acb730e0fb837bf7f1115a3` with `mise run setup` and
`blood build -o broski`. In the current checkout, run `mise run setup`,
`mise run lab-build` and `lab/native/lab upgrade-notices /path/to/earlier/broski`.
The lab executes that binary with your permissions. Use only a build you trust.

The earlier daemon hands off a warning. The current daemon adds incident
history tables and spends one authorized start. After rollback the earlier
daemon hands off the recovery. On upgrade again, the original daily limit
still applies until the operator increases it. Each launch uses the same
instance after all previous connections close. This checks one native
database upgrade path. It does not switch helper versions or simulate power loss.

### Optional incident history

The unpaired dispatcher defaults to off. Use `explore_on` with the current
incident event and revision, attempt zero, an empty destination and a
positive daily start limit in `text`. This selects one incident at a time.
The limit counts starts for that source account across selections and
restarts, using UTC days. `explore_off` takes empty text and withdraws
the selection. Re-enabling it preserves spent starts. Editing only the
limit affects future starts and lets a reserved lookup finish.

After an idle second, a current pending warning or critical observation
can reserve one lookup. On a later idle turn the dispatcher checks the
same selection, grant and revision before recording the last critical
revision among the preceding 32 observations. Zero means no match.
An unfinished lookup keeps its charge. This experiment updates a local
journal only. It has no model, delivery or external tool path.

`lab/native/lab exploration` compares identical feeds with the feature
off and on, advances a controlled clock, then checks automatic processing
with the ordinary daemon.

## Poll a synthetic private conversation

Use the [fixture](../lab/native/telegram/fixture.blood) in a fresh private directory. Assign one
synthetic bot to one instance. Keep `broski.poll` in place. It excludes a second
poller independently of the dispatcher. The fixture creates a temporary CA,
`poll-ca.pem`, and a canonical `poll.json` with `port`, `bot`, `sender` and
`chat` in that order. Its `telegram` grant stores the last three IDs as
account, principal and audience respectively. Never supply a real token.

The installed Linux `terminal` suite runs `pair --loopback` in three fresh
instances. The rejection checks target Ubuntu 24.04 with libcurl 8.5.0
and OpenSSL 3.0.13. Other versions or TLS backends may report different
alerts or reject the certificate at a different point in the handshake.
These expectations apply only to the lab.

With an untrusted chain the fixture must receive a fatal
`unknown_ca` alert. With a mismatched IP the handshake must finish and the
client must close without sending application data. Neither failure may
retry or save private access. A valid certificate must allow pairing and
automatic polling.

`broski --poll-test BINDING` checks `getMe` before reporting `ready`.
If a tick cannot verify the original grant, the poller reports `retired`
and exits. Start a new poller to use a replacement grant. Its first
request omits the offset.
Each private stdin line supplies a simulated request start in Unix seconds
(`start`), elapsed seconds including sleep (`elapsed`) and uptime excluding
sleep (`awake`). An optional `cut` of `during` or `after` exits inside the
transaction or immediately after commit. `loss: true` reports possible
expiry after a day without coverage or clock rollback. Before the first
successful batch, `poll_baseline` records the first request start across
restarts. After success, `poll_coverage` records the last successful start
and carries the warning forward, including across empty polls.

The recording endpoint exercises [Telegram's ordered queue prefix](https://github.com/altaywtf/broski/issues/17)
and short responses with a pending tail. For reordered fixtures it adds
`lab_pending_prefix`, the IDs before reordering. Telegram does not provide
this field. An inconsistent manifest or changed body for the same private
message ID rolls back the batch. If a response exceeds 1 MiB, the next
request omits the offset and asks for a single update with a 4 MiB cap.
The usual limit of 100 resumes after a successful commit.
Only new private text messages create work. Each message ID starts its own
case due at request start. Rejected updates contribute only to a counter.

## Control synthetic work

Start one `broski --daemon BINDING` in the instance directory after
provisioning the grant. Keep `broski.writer` in place. A process lock
excludes other dispatchers. Intake pipes can still deliver corrections.

Only the trusted launcher may use the control pipe. It supplies approvals
and independent observations from the synthetic receiver. Never forward
worker output directly to this pipe. The recording receiver exercises the
transport boundary.

Read `ready` and use its `owner` for this connection only. Send one JSON
object per line, at most 4096 bytes before LF. Paired `approve_tool` and
unpaired `report` permit 16384 bytes because they wrap JSON as a string.
Unpaired `confirm_notice` also permits 16384 bytes so adding the receipt
to a maximum-size notice request cannot overflow the line.
Serialize writes from the launcher, including partial
writes. Drain stdout continuously.
The daemon allows five seconds for startup lock contention. It gives
control replies one second to drain after a short write. A transport
write never waits inside the final authority check. After a disconnect,
check `status` before issuing any commands that change work.

```json
{"v":1,"op":"status","owner":123,"id":90,"revision":1,"attempt":0,"destination":"","text":""}
```

All fields are required. Use the intake event ID and returned revision.
The [controller](../lab/native/coordination/recovery.blood) shows each exchange.

### Offline restore and rollback

`lab/native/lab restore` enrolls one synthetic operation in `restore_scope`
before taking a SQLite `VACUUM INTO` snapshot. The lab verifies integrity
and foreign keys on a second installation. Ordinary dispatchers refuse
both enrolled copies. Use only trusted lab files for this exercise.

`broski --restore-test /absolute/path/to/receiver.db` starts a quarantined
controller. The trusted launcher keeps this SQLite recording receiver
outside the snapshot. It grants the new process access to one exact
operation. The controller must `refresh`, `reconcile` and `activate` before
it can use `approve`, `claim` or `send`. A receipt arriving after inspection
forces another reconciliation. The receiver serializes owner changes and
recordings. An older sender cannot record after ownership changes. If the
receiver aborts after the local hold commits, preserve the hold. A fresh
controller can retry the exact attempt after checking that the receiver
still has no receipt. Each activation permits one handoff. An aborted insert
requires fresh authorization and inspection even in the same process.
The receiver's unique operation key prevents a second recording.

This tests an offline handover with two processes on one host. It does
not restore live integrations, move credentials or authorize a cutover.

### Offline worker

`lab/native/lab workers` runs a dispatcher and two worker installations with
separate databases. The [launcher fixture](../lab/native/coordination/workers.blood)
owns the pipes and identifies each host. Never connect worker output directly
to the daemon. This test does not authenticate a network peer.

`broski --worker-test HOST` reads local `project_access` grants. `pull PROJECT`
returns the authorized instance, project and local grant generation. A bare
`pull` picks the oldest grant. Grant
IDs are assigned locally. Replace a permission with a fresh row to change it.
After `approve` and `claim`,
the trusted launcher requests a `pull` from the unpaired daemon with that
host as `destination` and the complete pull response as `text`. This consumes the
same attempt as `send`. Route the returned assignment only to that host.

The worker stores acceptance before replying. `status`, `run` and `retire`
take a JSON object with `instance` and `attempt`. The only operation looks
up the approved question in local project observations. Reading the result
and saving it share a transaction. Replaying `run` returns the saved result,
including `missing` if no observation matched.
An empty string is a result. The worker returns `too_large` instead of a
receipt if wrapping the report would exceed the frame budget, reserving
256 bytes for control fields. The original result remains in the worker store.
Removing or replacing project access retires pending work.

After restart, read `status` for the attempt ID and `worker.host` and
`worker.project`. Only the original binding and grant generation can
recover this route. The launcher passes the original host and the worker
receipt to `report`.
A current result stays `unverified` until an independent check passes.
After a stop, a retirement receipt
proves cessation. Only `absent` also proves the lookup never ran. A worker
that missed the assignment records the retired key before acknowledging
absence, so a delayed assignment cannot start. Losing contact never frees
an assignment.
After restoring the same binding, the dispatcher can reconcile cessation
and absence for a stopped attempt. It cannot accept a previous generation's
result or expose the prior route. A different binding cannot settle the stop.

### Independent observation checks

The offline operator records the verifier's observation in the dispatcher
database, separate from the worker. Append to `observations_checked` with
a `NULL` artifact ID, verifier, attempt, revision, project, exact goal,
observation and check result (`1` for pass). The launcher supplies the
verifier identity in `destination` and the decimal artifact ID in `text`
on `verify`. Only the unpaired trusted control pipe accepts this command.

The dispatcher compares the worker report with the newest observation for
that project and goal. The verifier must differ from the worker. The check
and completion share a transaction. `status` names the verifier as the next
actor while the report awaits confirmation. After success it records the
artifact ID, attempt and revision. The lab trusts the operator to identify
the verifier and supply current observations. It exercises no live hosts.

When a correction supersedes the goal, stop the old revision and collect
its worker retirement receipt. For this read-only lookup, the operator
can then send `retire_lookup` with the old event, revision and attempt.
This records retirement separately from success and nonexecution. A new
approval is still required to dispatch the correction. Restoring the same
binding permits retirement but keeps the previous result and route hidden.

Editing or stopping a schedule also makes its previous occurrence obsolete.
Retire the stopped lookup before waking the edited schedule. The dispatcher
refuses paired startup until every worker assignment has a settled result
and a cessation receipt. Stop even a verified lookup and record its worker
receipt before switching. Later stops can cover earlier revisions.

### Dispatcher commands

- `status` includes up to 64 pending entries in revision order. If the page
  is full, add `after` with the last listed revision to get the next page.
- `approve` names the exact destination and input text for one investigation.
  Use the returned `attempt` for `claim` and `send`. Repeat the approved
  destination and text on `send`. The `request` frame is the transport.
  Its instance, owner, case, revision, event and attempt identify the work.
  The synthetic receiver uses one session per attempt and the revision
  as the evidence version.
- `stop` takes a reason and attempt zero. `admitted` blocks the scoped case
  through the requested revision in memory. `saved` commits cancellation.
  The daemon waits up to five seconds for the write lock. Forward each
  `interrupt` to its original receiver. Check `status.pending` in the
  decoded status text after disconnect. Report `ended` for each original
  event, revision and attempt with distinct evidence of local and remote
  cessation. Pending entries with attempt zero represent local queues.
  These include approvals and claims that never reached `send`. They
  receive no interrupt. Report `ended` for each in revision order,
  after proving all earlier revisions have stopped.
- `reply` records a current worker response. Only `confirm` or `failed`
  with independent receiver evidence resolves an uncertain transport.
  Inspect `status` for the original attempt, next owner and evidence.
  Stopping work leaves its transport outcome intact.
  Startup rejects contradictory attempt and effect records.
- A correction advances the case revision. An unresolved earlier transport
  blocks further dispatch for that case. Other cases can proceed.
  Restart discards unused approvals and claims. Require fresh intent
  before approving again. Never replay queued commands after a crash.

## Refresh a due commitment

On the trusted control pipe, send `authorize_refresh` with the same fields
as `status` for a current intake event. Use attempt zero and empty
`destination` and `text`. The event must have no previous attempt.
`authorized` replaces the proposed investigation with a private local
refresh. Message text and deadlines alone cannot authorize work.

After the deadline, the daemon can finish the refresh across restarts.
At commit it checks the original grant generation, revision, stops,
unresolved transports and helper proposals. A correction or grant loss
invalidates pending authorization. Use a new revision and authorize it
explicitly. Completed results remain available for review after corrections.

Read `refresh` in the decoded `status` text for the authorizing owner,
time and grant generation. Its `result` stays null until completion.
The result references the commitment by event and revision within this
account. It records current and previous deadlines, seconds overdue,
observation time and completing owner.
`next` names the daemon while queued, the receiver for an uncertain
transport, or the operator to review the completed refresh.
No model, notification or external write starts on a deadline.
Run `mise run recovery` for the [restart fixtures](../lab/native/coordination/due.blood).

## Build the offline Linux archive

On a clean Linux x86-64 checkout with the pinned tools, run `mise run setup`
and `mise run bundle-setup` with network access. Then `mise run bundle`
builds `broski-linux-x86_64.tar` offline. The archive contains the daemon,
launcher, compiled helper, versions, checksums, license and notices. It
excludes credentials, test clients, certificate authorities and instance data.

Build on the oldest target you intend to test. The lab uses GNU `readelf`
from binutils to record direct shared libraries and imported symbol versions
for the daemon and helper in `VERSIONS`. It checks those entries again after
extraction. The launcher links statically. These entries cannot establish
compatibility with every transitive dependency or kernel.

At staging and after extraction, GNU `readelf` also checks the helper's
embedded Bun revision independently of `bun` on `PATH`. For Bun 1.5.0 on
Linux x86-64, the `.bun_aot` host record starts at section offset `0x28`
and contains the full commit at `0x38`. The lab checks the record tags,
size and pinned commit. Review this layout when changing Bun. This check
detects revision mismatches but cannot authenticate the executable.

On a minimal Ubuntu 24.04 system the daemon needs `libcurl4t64` even for
`doctor`. The dynamic loader runs before the command. A daemon built on
Ubuntu 26.04 required `GLIBC_2.42` and failed on 24.04 with glibc 2.39.
Rebuilding the daemon on 24.04 allowed the same helper and launcher to start.

The installed-pair job extracts this checkout's own archive under umask
`027`, checks that the three programs retain mode `0755`, then exercises
the extracted binaries in the isolated lab below. The host supplies system
libraries and kernel isolation. The checksums detect incomplete copies.
They do not authenticate downloaded archives. No package is published.

`helper/broski-inputs.json` lists the helper compiler's inputs. The Blood
packager collects notices from those package directories, including nested
dependencies, and verifies pinned upstream notices for missing files.
`NOTICES` includes JavaScriptCore `COPYING.LIB`, TinyCC `COPYING`, lsquic
`LICENSE` and `LICENSE.chrome`, ls-qpack `LICENSE`, BoringSSL `LICENSE` and
its `third_party/fiat/LICENSE` and `third_party/fiat/AUTHORS`, ICU 79.1
`LICENSE`, lol-html `LICENSE`, and Highway `LICENSE` in full. Highway's
license and Fiat's `AUTHORS` have no final newline. The packager verifies
ls-qpack's complete `deps/xxhash/xxhash.c` and includes only its 32-line
license header. Bun embeds the full `src/runtime/ffi/libtcc1.c` source in
the helper. The packager verifies the complete source and includes its
opening comment (lines 1–29), including the linking exception, in `NOTICES`.
Redistribution of the embedded source remains unresolved.

For Bun's ten Linux x86-64 TinyCC translation units, the packager verifies
seven complete source files and includes seven distinct opening notices.
`libtcc.c` supplies the identical lines 1–19 shared with `tccgen.c`,
`tccdbg.c` and `tcc.h`. `tccpp.c` keeps its extra space on line 3.
Its notice and those of `tccelf.c`, `tccasm.c` and `tccrun.c` end at
line 19. The notices in `x86_64-gen.c` and `i386-asm.c` end at lines 21
and 20 respectively. `x86_64-link.c` has no opening notice. Bun's patches
leave these openings unchanged.

`tcc.h` includes `elf.h`, `dwarf.h` and `stab.h`, which includes `stab.def`.
The packager verifies the complete `elf.h`, `dwarf.h` and `stab.def` files
and copies their first 17, 27 and 20 lines respectively. `stab.def` keeps
both comments and the blank line between them, ending after the Cygnus
Support credit and before the form feed on line 21.

For five generated JavaScriptCore members, the packager verifies three
complete WebKit `98ba5155` generator sources as inert `.txt` inputs.
The evidence below comes from the Linux LTO build log and templates.
The generated `.cpp` files were unavailable for direct comparison.

- `BytecodeDumperGenerated.cpp`: `generator/DSL.ts` selects the non-assembly
  banner in `generator/GeneratedFile.ts` (lines 27–65). Step 601 ran on
  2026-12-18. The packager fixes the year at 2026. All 26 lines, including
  the autogenerated line, matched `Bytecodes.h`, `BytecodeStructs.h` and
  `BytecodeIndices.h` from that step byte for byte.
- `InspectorBackendDispatchers.cpp`, `InspectorFrontendDispatchers.cpp`
  and `InspectorProtocolObjects.cpp` share the `CopyrightBlock` from
  `inspector/scripts/codegen/generator_templates.py` (33–58). Removing
  the opening string prefix gave the exact first 26 lines of each
  corresponding header from step 1871.
- `YarrCanonicalizeUnicode.cpp` (step 3262): template evidence only.
  `yarr/generateYarrCanonicalizeUnicode` (34–57) supplies the 24-line
  comment after removing the assignment prefix.

JavaScriptCore's `CMakeLists.txt` (2228–2231) passes `ucd/CaseFolding.txt`
directly to the Yarr generator. The pinned file matches Unicode 17.0.0
(`SHA-256 ff8d8fefbf123574205085d6714c36149eb946d717a0c585c27f0f4ef58c4183`).
The packager verifies the complete file and copies lines 1–5 verbatim,
including the 2025 copyright, trademark notice and terms URL. That section
points to Unicode License V3 in the existing ICU 79.1 `LICENSE` section.
Whether the generated tables are in the shipped binary and whether the
notices meet all legal requirements remain unresolved. Redistribution
stays on hold.

The packager also verifies three complete JavaScriptCore `runtime` sources
and includes their opening notices: `VM.cpp` (lines 1–27),
`JSGlobalObject.cpp` (1–30) and `JSONObject.cpp` (1–25). It preserves
contributor lines, trailing spaces and the final line feed.

Four more source notices come from the same WebKit revision. The packager
checks each complete file and copies these lines verbatim:

- `JavaScriptCore/inspector/InjectedScriptSource.js` (1–28): Apple and
  Google credits and all three conditions, including the endorsement clause.
- `JavaScriptCore/JavaScriptCorePrefix.h` (1–24): Apple's 2018 notice.
- `WTF/wtf/generic/RunLoopGeneric.cpp` (1–25): Konstantin Tokavev and
  Yusuke Suzuki. `WTF/wtf/bun/RunLoopBun.cpp` includes this file on line 6.
- `WTF/wtf/PreciseSum.cpp` (1–59): Apple's opening comment, the blank
  line and the full MIT notice for Radford M. Neal's xsum implementation
  and Keita Nonaka's C++ port, including trailing spaces.

These ranges describe the source files. Binary inclusion and legal review
remain open. Redistribution stays on hold.

The reconstructed Linux x86-64 target identifies four candidate Rust build
inputs. Inclusion in the helper and source availability remain unverified.
`NOTICES` includes `encoding_rs` 0.8.35 `COPYRIGHT`, `LICENSE-APACHE`,
`LICENSE-MIT` and `LICENSE-WHATWG` in full. It keeps separate `LICENSE`
files for `cssparser` 0.36.0 and `dtoa-short` 0.3.5 because only the former
has a trailing space on line 38. For `selectors` 0.33.0 the packager checks
all of `selectors/lib.rs` and copies the MPL notice on lines 1–3, including
the final line feed.

After extraction, the lab checks each text against its pinned SHA3-256
digest. Review of individual file headers,
relinking requirements and Bun's other native dependencies remains open.
`@npmcli/agent` 4.0.2 declares ISC but omits a copyright notice in the
package and release tree. The inventory flags that gap. Keep this archive
in the lab. Do not redistribute it.

## Start with empty Linux state

The `storage` suite also runs the extracted programs in an empty Linux
root. The lab supplies their shared libraries, a service account entry,
procfs, a temporary directory and two empty private directories. No shell,
JS runtime command, SDK client or lab receiver is installed inside.
The service runs with an empty environment and loopback only.

The `clean` scenario runs `init`, `doctor` and one synthetic terminal
request. After killing the dispatcher and reopening the same instance,
the lab repeats the event and checks the saved answer and provider count.
This exercises a minimal filesystem on the CI kernel. A fresh operating
system installation and a production installer remain untested.

The installed Linux [terminal suite](../lab/pair/clients/terminal.blood) answers
`finish`, then records `finish newer` in another case without `--think`.
Once the new evidence invalidates the original context, `status` hides the
stored answer. Replaying the event before and after restart leaves it hidden,
adds no attempt or provider traffic, and leaves an unrelated answer visible.

## Measure installed startup

The Linux `storage` suite times the first paired launch and a restart of
the same instance from spawn through the ready frame and helper PID lookup.
The lab has initialized the intake database and grants. The first launch
starts without a helper ownership database. Ready signals protocol
ownership. SDK loading can continue afterwards. OS file caches may be warm.

At each ready frame the lab sums resident bytes from `/proc/PID/statm`
for the daemon, helper and context reader. It excludes the supervisor and
synthetic receiver and checks the sum against the remaining namespace.
These snapshots can count shared pages more than once. The suite's
separate sampled peak includes the receiver and other storage scenarios.

`complete` also reports peak summed RSS from scans strictly inside the first
timed reply, from before spawn through saved confirmation. Scans tied with
either endpoint are excluded because their order is uncertain. The existing
sampler sleeps 10 ms between scans. It excludes PID 1, the TLS host and the
reply sink for this peak, retaining the manual poller and any transient
children. Short spikes can be missed. The first confirmation snapshot is
taken separately after timing stops.

## Check the installation switch

The Linux `storage` suite uses the archive just built by this checkout.
It cuts the archive after the first 512 bytes of the helper. GNU tar must
report failure. The lab compares the complete daemon and partial helper
with the originals and checks that `current` still selects the original
root. It leaves the interrupted extraction in place for the first launch.
This simulates a truncated transfer. It does not simulate a power failure.

The suite stages two copies of the same build in different roots.
All restarts and switches back use that build. Synthetic terminal status
hides saved answers with missing input snapshots. Never run earlier
binaries on upgraded state: they can show stale replies.

A partial stage and an uncommitted `next` link leave the original
installation selected. With the database writer held, the test starts
the first daemon through `current`, verifies the original executable,
switches `current` by rename, then releases the writer. It compares the
delayed helper's device and inode with the original file. After the pair
finishes the first request and shuts down, the lab removes the four files
in `interrupted` and the empty directory. Restart and rollback must select
both executables together, keep the same instance and finish a fresh request.

On the first launch from the newly selected root, the test kills the
dispatcher after it claims work and before inference. It waits for the
helper to exit. The restarted dispatcher must reject the old owner's
command and the same claim under the new owner. The lab reads the first
request's answer through the daemon with the original attempt and checks
that the helper journal ties the answer to the same session, attempt and
original prompt. Replaying the first delivery through intake must return
`duplicate`, preserve the answer in both places, leave the attempt count
unchanged and make no provider request. Fresh approval for the second
request permits one inference. Rollback must finish one further request.

The lab keeps the staged copy while selected and while an intake still
runs from it across rollback. After rollback and shutdown, the supervisor
checks that it and the ledger receiver are alone in the private PID
namespace. It unmounts the shared directories and removes only the staged
copy. After restarting from `current`, the lab checks the saved answer
through the daemon and in the helper journal, then finishes one fresh request.

This exercise assumes a trusted supervisor that serializes launches.
It does not test production cleanup, schema changes between releases,
power loss or package authentication.

## Run the installed pair

Use `broski --pair BINDING` only in the [isolated Linux lab](../lab/pair/).
Install the [launcher and helper](../helper/README.md) at `/broski-launcher`
and `/broski-helper` in the disposable root. Reserve
`/state` for it, owned by the service user with mode `0700`. Keep the daemon
database in a separate private working directory. Mount procfs in a fresh
PID namespace and expose only loopback. Use synthetic data and the
`synthetic/fixture` provider. Keep using paired mode for that database.

The [launcher](../helper/launcher.c) requires Linux x86-64, Landlock ABI 3
or newer and seccomp filters. Policy setup failure reports `unavailable`
before the SDK starts. Only `/state` permits file writes. Keep authority
files, receiver evidence and all aliases to them outside the helper state
and runtime paths. See the [boundary and limits](../helper/README.md#supervised-storage).
On macOS the installed daemon runs offline. The `local` suite checks that
supervised startup and private registration refuse before opening state.
`mise run lab-build` also builds `lab/native/pairing-fixture` on macOS.
Only the native lab's pairing commands use this probe to exercise the
loopback stubs. It cannot start a supervised helper. Track Mac helper
isolation in [#158](https://github.com/altaywtf/broski/issues/158).

- After `claim`, send `think` with the same attempt and empty destination
  and text. `queued` means the daemon saved the request. Use `turn` with
  the same fields to inspect the session, prompt, admission and result.
- While `running`, `nudge` accepts one steering input in `text`. A durable
  correction still requires a new intake revision. Stop superseded work.
  A pending model request can return `busy` before reservation. Check the
  turn and retry the same nudge only if it is still running.
- `proposed` requires a second decision on the trusted control pipe.
  Send `review_tool` with the attempt and empty destination and text.
  Review the returned `proposal.text`: it names the instance, principal,
  grant generation, revision, tool call, exact arguments and destination.
  Only the synthetic `record({})` proposal is supported.
- To authorize the recording, send `approve_tool` with that exact string
  in `text` and an empty destination. `authorized` allows one `send` for
  60 seconds. A repeated decision returns `duplicate` and cannot extend
  the deadline. Leave the proposal pending if the approver is unavailable.
  The receiver hold survives expiry and restart. Verify the receiver
  record before `confirm` or `failed`.
- A trusted launcher handling a helper callback can submit `tool_callback`
  with the observed call ID in `text` and an empty destination. Blood reads
  the arguments from the decision. This path competes with `send` for the
  same approval. The helper has no access to the control pipe. The test
  ledger returns the original instance, owner, attempt, event and revision
  alongside its proof. The launcher verifies those fields and submits
  `recorded-INSTANCE-OWNER-ATTEMPT-EVENT-REVISION-HEX` or `absent-...`
  with the original 32 hex digits, including for older ledger entries.
  The daemon checks for misrouting. The launcher remains responsible for
  obtaining authentic evidence.
- `idle` records local SDK clearance. Supply independent cessation evidence
  through `ended`. In the [pair recovery fixture](../lab/pair/clients/conversations.blood),
  the synthetic provider hands the stalled request to a separate worker.
  After disconnect and local idle, the fixture checks that the worker is
  still running and the stop has no proof. It releases the worker, reaps it
  and checks its discarded completion before reporting `ended`. Both interrupt
  orders check the saved proof after restart and count requests to catch replay.
  A live helper holds an exclusive lock. If restart returns
  `unavailable`, check the old process before retrying. Restart inspects
  unfinished prompts and cancels them without resubmission.
- If the helper exits or sends malformed output after `ready`, keep the
  original control pipe open. Read `status` and `turn` or request `stop`.
  Wait for `saved` before treating an admitted stop as durable. While the
  helper is absent, `think` and `nudge` return `unavailable` and `send`
  returns `stale`. Restart in paired mode to recover. A child exit proves
  neither remote cessation nor a receiver outcome.
- A recovered proposal blocks approval until reconciliation. If the daemon
  never marked transport started, verify the receiver independently. Send
  `absent` with the original attempt and proof in `text`. An empty inbox or
  missing receipt cannot prove nonexecution. Check `turn` for `reconciled`.

## Final reply recovery

`mise run recovery` runs the [installed receiver](../lab/native/coordination/replies.blood).
`mise run replay` generates [delivery orders](../lab/replay/replies.tear.ts).
The Linux [paired answers suite](../lab/pair/coordination/replies.blood) runs the packaged
helper against the synthetic provider. It delays acceptance across a
restart and returns an old receipt on a different connection.
Use only synthetic data in a private directory. The receiver listens on
`reply.sock` and records requests separately from acceptances.

`--pair-replies-test BINDING` enables automatic delivery for paired chat.
Scheduled occurrences have no incoming chat message. Completing a scheduled
investigation does not authorize a notification. Its answer stays private.
`--replies-test BINDING` lets the fixture supply helper frames and step the
same worker across crash boundaries. Both use the daemon's writer lock.
Neither mode contacts a remote service.

While context is being checked, the daemon hides the answer and waits.
Only the current attempt can send after the check succeeds.

Check `delivery` in private `status` or `turn` output. A `held` reply may
already have reached its audience. Restart preserves that state. Only a
complete matching acceptance on the original connection confirms it.
This receiver cannot prove nonexecution. Keep the hold if the response
is lost. Tool controls such as `confirm` and `absent` apply only to proposals.
If the reserving sender detects a stop, correction or lost permission before
it sends, it records `cancelled`. A replacement process cannot infer that
handoff never started.
A held or confirmed reply blocks another approval for that run, including
after restart with `--pair`. Use a new revision to request a correction.
Plain `--daemon` refuses a database that contains paired turns.

## Recover deadlines

Use the trusted daemon pipe to set a schedule. Start with revision 1.
Each edit must supply the next revision. Use the current `ready.owner`.

```json
{"v":1,"op":"schedule","owner":123,"id":7,"revision":1,"zone":"Australia/Lord_Howe","local":1775353500,"period":86400,"text":"inspect"}
```

`local` encodes the requested calendar fields as Unix seconds **as if UTC**.
The example means April 5, 2026 at 01:45 in Lord Howe. Blood resolves
the earlier instant in a fold. It moves a missing time forward by the
actual gap (02:15 becomes 02:45 there). The next day uses the original
local time. Missing or invalid zone data returns `zone_error`. Restore
the database and submit a new revision if a wake entered that state.

- `period` zero runs once. Values below 86400 count elapsed seconds.
  Whole days up to 365 follow the local calendar. After sleep, each
  recurring schedule queues only its latest due occurrence.
- Use `schedule_status` or `schedule_wake` with the `status` frame fields
  and positive schedule ID and revision. Decode the status `text` for
  `due`, `cursor`, `held` and the current revision's `event`, if any.
  `last_event` retains the latest work ID across edits for reconciliation.
  Use the negative event ID and `serial` as the work ID and revision.
  Scheduled cases use negative IDs to keep intake cases separate.
- Send `schedule_stop` with the `schedule_status` fields and exact
  schedule revision, even when `event` is null. `schedule_stopped`
  disables future wakes and dispatch for that revision. To interrupt
  a worker and verify cessation, use `stop` on its work ID. Stopping
  work from an earlier revision cannot cancel a later schedule.
- A wake commits the occurrence, pending work and cursor together. Only
  the latest work for the current schedule revision can enter dispatch.
  Approval, claim and send still apply. An uncertain send holds that
  schedule across edits until the receiver supplies evidence. A confirmed
  instant advances the cursor without queuing another run, even after
  edits. Unsent work can still be rescheduled. Each wake checks the
  principal and audience pinned by the account's first delivery. Stopping
  its latest work also stops recurrence for that revision.
- The daemon checks the control pipe before each automatic wake and
  defers wakes while saving stops. It rechecks persisted deadlines at
  least once per second when idle. `--daemon-test` disables automatic
  wakes and accepts a test `clock` frame with Unix seconds in `now`.
  See [the clock fixtures](../lab/native/coordination/deadlines.blood) and run `mise run deadlines`.

## Replay a receipt

Run `mise run replay` to exercise the packaged binary with [Tear](https://github.com/anomalyco/tear).
The intake model reopens the writer between deliveries and changes grant
availability. Its negative control deletes the proposed effect. Keep the
`intake:` prefix when replaying that model.
The `recovery:` model reorders sends, replies, stops, corrections and
restarts. Its negative control erases the unresolved transport.
The `deadlines:` model mixes jumps, rollbacks, edits, wakes and restarts.
Its negative control deletes a committed occurrence.
The `due:` model reorders authorizations, corrections, stops, grant
restoration and restarts. Its negative control erases a completed result.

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

`mise run verify` checks [work budgets](../lab/bench/main.blood) and exact stdio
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
