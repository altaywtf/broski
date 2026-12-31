# Broski lab

For the OpenCode plugin, run the [isolated restart test](opencode.md#verify-locally).
The standalone lab uses synthetic data in a fresh directory for each test.
For an interactive session, follow the [terminal guide](cli.md).

## Run the lab

Install [mise](https://mise.jdx.dev/), `curl`, `unzip`, `ar`, OpenSSL 3+ and
libcurl 7.80+ with HTTPS and development headers. On Apple Silicon use
Homebrew's default prefix and put OpenSSL 3+ on `PATH` for test certificates.
`broski doctor` checks libcurl version, TLS backend, HTTPS support and
callback registration. The lab targets these
[Blood 0.0.27 platforms](https://github.com/anomalyco/blood/blob/v0.0.27/README.md):

- macOS 15+ on Apple Silicon with Xcode Command Line Tools.
- Linux with glibc 2.27+ and Clang 16+. Default x86-64 builds require
  Intel Haswell, AMD Zen or newer; arm64 requires AWS Graviton2, Raspberry
  Pi 5 or newer. For older CPUs set `BLOOD_CPU=generic`.

Review `mise.toml` before trusting it, then run once per checkout with
network access:

```sh
mise trust
mise install
mise run setup
```

[SQLite setup](../lab/setup_sqlite.blood) verifies SQLite 3.55.0 against its
published SHA3-256 and builds a static library with FTS5 and mutexes.
`mise run setup` also fetches Blood's locked `time` package, lab subscriber
dependencies and replay tools. Install `tzdata` for named zones; repeat setup
after changing the compiler, SQLite pin or lockfile.

## Verify the build

Run `mise run verify` offline. It checks the Blood package, lint, unit
tests, isolated processes, SQLite recovery, work counts and receipt replay.
On Linux, `mise run live-cases` separately builds the real `broski-talk`
transport and exercises it against a loopback OpenCode stand-in without
login; closing the local connection does not prove a provider stopped.

`mise run lab` checks two isolated copies, stop/status after killing a
stalled worker, stale late answers and frame limits; `mise run integrated`
covers [crash cuts and revocation](../lab/integrated.md) with Tear;
`mise run coordination` checks
[multi-case intake](../lab/native/coordination/intake.blood);
`mise run poll` checks [synthetic private intake](../lab/native/telegram/poll.blood)
and `mise run replay` varies [poll order](../lab/replay/poll.tear.ts);
`mise run recovery` runs the
[daemon crash tests](../lab/native/coordination/recovery.blood), `workers`,
`replies` and `due` with a recording receiver. `mise.toml` and
`lab/native/main.blood` list remaining scenarios (`deadlines`, `local`,
`cases`, `retrieval`, `preferences`, `summaries`, `restore`, `incidents`,
`exploration` and the rest of `verify`).

## Follow one synthetic case over MCP

Repeat wire checks with `lab/native/lab resources` and
`lab/native/lab subscriber lab/native/subscriber`; setup fetches the
[locked sources](../lab/subscriber/package.lock) and later builds work
offline. `--mcp-test REFERENCE` exposes one `broski://progress/REFERENCE`
over stdio for a trusted local client, using terminal local authority and
explicit progress share with no separate session identity. Each read
requests the five `follow` fields and rechecks both grant generations;
a changed grant ends the connection and a slow reader must refresh. MCP
2026-07-28 samples progress about every 100 ms and sends coalescing
URI-only notifications; revocation ends the stream and no path starts
inference.

## Review a bundled extension

Inspect a version before granting access; replace `REFERENCE` with the
value from inspection and inspect again after a change, restart or lost
reply:

```sh
printf '%s\n' 'inspect checklist 2' | broski extension
printf '%s\n' 'enable checklist 2 with checklist and checklist_record' | broski extension REFERENCE
```

The response shows requested version and access alongside selected version
and state. The [catalog](../helper/catalog.ts) lists bundled choices; chat
cannot install code from a path or URL. `daemon --synthetic` in the installed
Linux lab loads the selection; changing configuration retires that helper
and needs a restart, while private polling runs without terminal extensions.

The brief skill adds prompt instructions. Checklist 1 lists fields to
review; version 2 can propose a recording approved separately by the trusted
launcher; version 3 exports a newer API so the helper reports rejection and
skips activation. Inspect it and send `roll back checklist` with the new
reference to select the previous compatible version with access disabled.
`disable checklist` keeps the selection; `remove checklist` clears it;
neither clears unresolved transport evidence. To add one, review its
self-contained source and register loader, version, SHA-256 and requested
tools in `helper/catalog.ts`, then run `bun build.ts --catalog` in `helper`.
Packaging rejects stale catalogs or changed source bytes; Blood pins the
reviewed entry and terminal grant generation. A different external action
needs its own authority and receiver contract.

## Choose one offline OpenCode session

The installed `chosen` scenario runs a second OpenCode client inside the
Linux lab with its own database, no provider access and session reopening
between commands. The owner links one SDK session to paired private chat by
confirming `share status and allow private stop`; the trusted adapter passes
IDs to `--session-test`. Paired chat can ask `/case status REFERENCE 1` or
send `/case stop REFERENCE 1`, requiring the current link and grants.
Replies contain progress for revision 1 while messages and model output stay
out of chat; a saved stop can report unknown remote cessation after restart.
Removing the link ends adapter access and retains case, stop and evidence.

### Advisory notes between sessions

Offline launcher `--session-test` operations `watch TARGET SOURCE` (target
task and one prerequisite separated by a space, `-` for none) and
`offer SOURCE TARGET` compare an opted-in session with one linked source.
An exact task match means duplicate work, a match with prerequisite a
dependency, and an unrelated offer ends comparison. For a match the SDK
client requests `note TARGET SOURCE`; Blood checks watch, linked grants and
original revision under the writer lock, and the handoff is the daemon's
socket write to the trusted client. `unwatch TARGET SOURCE`, correction and
removal block later reads but cannot recall a handed-off note. The client
admits source reference, revision and relationship with a stable message ID;
no conversation text crosses sessions and notes grant no authority. This
trusts the launcher to identify the SDK session and uses synthetic accounts.

## Accept synthetic events

Start `broski --intake BINDING` in a private instance directory. The trusted
launcher selects the binding and connects one source to the private stdin
pipe; possessing the pipe authenticates that source. Keep launcher, arguments
and database under operator control; binding names are public. Never share
the pipe between accounts or expose it as a network endpoint.

The first launch creates an empty `grants` table; the
[offline fixture](../lab/native/coordination/intake.blood) provisions
synthetic grants and covers protocol details. Use a new binding per identity.
The launcher may provision an enabled grant on an open pipe only when both
binding and source/account pair are new. Disable with `enabled=0` and open a
fresh pipe after changing, replacing or re-enabling a grant; a pipe opened
while disabled stays unauthorized. The first accepted event pins principal
and audience for that source/account; changing either blocks further intake
including lookup. The no-argument lab protocol is separate.

Send one JSON object per line with all seven fields; `deadline` is absolute
Unix time in seconds, start with `expected` zero and use the returned
revision next.

```json
{"source":"pipe","account":"a","id":90,"case_id":1,"expected":0,"deadline":1900000000,"text":"check rain"}
```

`queued` means receipt, revision, pending run, deadline and proposed
investigation committed together; nothing dispatches. After 500 ms of write
lock contention `busy` permits retry on the same pipe. After `unavailable`
or a missing reply, restart and resend the same event; `duplicate` returns
the original revision. IDs are unique per source/account and may arrive out
of order; `stale` means another revision exists and rejected events create no
work. Incident, notification, worker, restore and schedule control pipes are
trusted-lab interfaces owned by their fixtures; keep their synthetic data
and trusted launchers in a disposable environment.

### Synthetic incident source

`lab/native/lab incidents` records a required alarm while the assistant is
down and replays it after restart without live services. The `incident`
grant uses the same envelope; `text` is JSON with `level` (`routine`,
`warning`, `critical` or `recovered`) and nonempty `detail`. Use a stable
case ID, last committed revision in `expected` and increasing event IDs per
incident (gaps allowed). Late events cannot roll back recovery; conflicting
reuse returns `conflict`. Observations never authorize inference or delivery.

### Idle summary comparison

`lab/native/lab summaries` (after `mise run lab-build`) compares two fresh
installations through the same outage, correction and five decisions using
installed intake and a scoped reader; a second account has its matching
report and the first never sees its marker. Two idle opportunities compare
extraction with and without summary reuse, requiring a full retrieval match
and fresh evidence after correction. One fixed-order run cannot establish
CPU advantage; the experiment leaves the runtime unchanged and measures no
live model costs.

### Private incident exercise

The installed Linux `due` suite pairs loopback chat, submits an outage twice,
corrects it while the first investigation stalls, then removes `/think`
while replacement stalls. The terminal follows the same reference without
reading the report. After restart the dispatcher retains report, correction
and withdrawal; an unrelated request gets one confirmed reply and a second
restart checks replay. The trusted private control pipe checks that the
withdrawn revision has no attempt and needs operator approval while the
confirmed reply needs none; remote cessation stays unknown.

### Complete reply latency

`sudo /tmp/installed-pair complete` measures 20 synthetic private requests on
Linux with one manual poller, provider and receiver kept alive. Each request
times a fresh daemon and helper from spawn through loopback poll, new SDK
session, confirmation at the local sink and journal entry; the fixture checks
audience, attempt, revision and full reply body. The p95 is the 19th sorted
duration, including fixture overhead and journal-read delay but excluding
pairing, installation and shutdown. History accumulates and OS caches vary;
missing, duplicate or unexpected replies fail. This is separate from
stalled-model and live provider latency.

### Incident notifications

`watch_incident` on the unpaired control pipe enables one case; `quiet_incident`
withdraws it, and intake grants alone cannot enable notices. A completed
local refresh may precede the owner's request; latest warning or recovery
stays eligible under the same watch until stop, supersession or loss of
authority, and sending the notice leaves refresh complete. For each
observation the launcher sends `notice`. The dispatcher returns an initial
warning and one escalation per incident until recovery; downgrades and
routine observations stay quiet, and recovery needs a complete alert handoff
under the current watch. Only case, revision, instance, audience and level
are handed off while the monitor records every required alarm. Before
writing, the dispatcher commits a hold and rechecks watch, grant, revision
and stop state; an uncertain write keeps the hold across restart. If it
exits after a complete notice but before saving the handoff, the launcher can
return `confirm_notice` after restart with the opaque receipt from the frame;
only the original watch accepts it and never replay the warning. Field
details are in the notification fixture.

### Upgrade and roll back an incident database

Build the earlier daemon in a separate trusted checkout of
`472d06e0c6698dab3acb730e0fb837bf7f1115a3` with `mise run setup` and
`blood build -o broski`. In the current checkout run `mise run setup`,
`mise run lab-build` and
`lab/native/lab upgrade-notices /path/to/earlier/broski`. The lab executes
that binary with your permissions; trust only such a build. It checks one
native database upgrade path, not helper versions or power loss.

### Optional incident history

The unpaired dispatcher defaults to off. `explore_on` takes the current
incident event and revision, attempt zero, empty destination and a positive
daily start limit in `text`; `explore_off` takes empty text. Re-enabling
preserves spent starts; editing only the limit affects future starts. After
an idle second a pending warning or critical observation can reserve one
lookup, with the dispatcher rechecking selection, grant and revision. This
updates only a local journal with no model, delivery or external tool path.
`lab/native/lab exploration` compares off and on with a controlled clock.

## Poll a synthetic private conversation

Use the [fixture](../lab/native/telegram/fixture.blood) in a fresh private
directory with one synthetic bot per instance, keeping `broski.poll` in
place to exclude a second poller independently of the dispatcher. The
fixture creates temporary CA `poll-ca.pem` and canonical `poll.json` with
`port`, `bot`, `sender` and `chat` in order; its `telegram` grant stores the
last three IDs as account, principal and audience. Never use a real token.
The installed Linux `terminal` suite runs `pair --loopback` in three fresh
instances and checks untrusted/mismatched TLS rejection, no retry or saved
access on failure, and valid pairing with automatic polling; exact alerts
depend on the Ubuntu 24.04 lab versions.

`broski --poll-test BINDING` checks `getMe` before `ready`; if a tick cannot
verify the grant it reports `retired` and exits. A new poller for a
replacement grant omits the offset on its first request. Each stdin line
supplies request `start` in Unix seconds, `elapsed` including sleep and
`awake` excluding sleep; optional `cut` (`during` or `after`) exits inside
the transaction or after commit, and `loss: true` reports possible expiry
after a day without coverage or clock rollback. `poll_baseline` records the
first request start across restarts; `poll_coverage` records the last
successful start and carries warnings across empty polls. The recording
endpoint exercises [Telegram's ordered queue prefix](https://github.com/altaywtf/broski/issues/17),
pending tails and reordered fixtures (`lab_pending_prefix`, not provided by
Telegram). Responses over 1 MiB omit the offset and ask for one update with a
4 MiB cap; the usual limit of 100 resumes after commit. Only new private text
creates work; each message ID starts its own case due at request start.

## Control synthetic work

Start one `broski --daemon BINDING` after provisioning the grant and keep
`broski.writer` in place. A process lock excludes other dispatchers; intake
pipes can still deliver corrections. Only the trusted launcher may use the
control pipe for approvals and independent receiver observations; never
forward worker output directly. The
[controller](../lab/native/coordination/recovery.blood) is the exchange
reference. Send one JSON object per line, at most 4096 bytes before LF;
paired `approve_tool` and unpaired `report`/`confirm_notice` permit 16384
bytes because they wrap JSON as a string. Serialize writes including partial
ones and drain stdout continuously. Read `ready` and use its `owner` for that
connection only; after disconnect check `status` before changing work.

```json
{"v":1,"op":"status","owner":123,"id":90,"revision":1,"attempt":0,"destination":"","text":""}
```

### Offline restore and rollback

`lab/native/lab restore` enrolls one synthetic operation before a SQLite
`VACUUM INTO` snapshot and verifies that ordinary dispatchers refuse the
enrolled copies; use only trusted lab files. `broski --restore-test
/absolute/path/to/receiver.db` starts a quarantined controller with the
receiver outside the snapshot. It must `refresh`, `reconcile` and `activate`
before acting; a receipt after inspection forces another reconciliation, an
aborted insert needs fresh authorization and inspection, and each activation
permits one handoff. This tests offline handover between two processes on one
host, not live integration restore, credential moves or cutover.

### Offline worker

`lab/native/lab workers` runs a dispatcher and two worker installations with
separate databases; the [launcher fixture](../lab/native/coordination/workers.blood)
owns pipes and identifies each host. Never connect worker output directly to
the daemon and do not expect network peer authentication. `broski
--worker-test HOST` reads local `project_access` grants; `pull PROJECT`
returns authorized instance, project and local grant generation. The worker
stores acceptance before replying, and `status`, `run` and `retire` take JSON
with `instance` and `attempt`. After a stop, a retirement receipt proves
cessation and only `absent` proves the lookup never ran; losing contact never
frees an assignment. Restoring the same binding lets the dispatcher reconcile
cessation and absence, but cannot accept a previous generation's result or
expose the prior route. Removing or replacing access retires pending work.

### Independent observation checks

The offline operator records verifier observations in the dispatcher
database, separate from the worker, via `observations_checked`; on `verify`
the launcher supplies verifier and artifact ID. A verifier must differ from
the worker and check plus completion share a transaction. The lab trusts the
operator and exercises no live hosts. A correction or stopped schedule
obsoletes its lookup; retire it with `retire_lookup` before waking or
switching, and the dispatcher refuses paired startup until every assignment
has a settled result and cessation receipt. Details live in the observation
and control fixtures.

### Dispatcher commands

`status` lists up to 64 pending entries in revision order (use `after` with
the last revision for the next page). `approve` names destination and input
text; use the returned `attempt` for `claim` and `send`, repeating
destination/text on `send`. `stop` takes a reason and attempt zero, blocking
the scoped case through that revision (`admitted`) and committing
cancellation (`saved`); forward `interrupt` to the original receiver and
report `ended` per original event, revision and attempt after confirming
local and remote cessation. `reply` records a worker response; only `confirm`
or `failed` with independent receiver evidence resolves uncertain transport.
Restart discards unused approvals and claims; require fresh intent and never
replay queued commands after a crash. A correction advances the revision; an
unresolved earlier transport blocks that case while other cases proceed.

## Refresh a due commitment

`authorize_refresh` on the trusted control pipe uses `status` fields for a
current intake event with attempt zero and empty destination/text; the event
must have no previous attempt. It replaces the proposed investigation with a
private local refresh; message text and deadlines alone cannot authorize
work. After the deadline the daemon can finish across restarts, checking
grant generation, revision, stops, unresolved transports and helper
proposals; correction or grant loss invalidates pending authorization.
Completed results remain available after corrections. No model, notification
or external write starts on a deadline. Run `mise run recovery` for the
[restart fixtures](../lab/native/coordination/due.blood).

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

The `storage` suite runs extracted programs in an empty Linux root with
shared libraries, service account, procfs, temporary directory and two empty
private directories; no shell, JS runtime, SDK client or receiver is
installed, and the service has an empty environment and loopback only. The
`clean` scenario runs `init`, `doctor` and one synthetic request, kills the
dispatcher, reopens and checks saved answer and provider count after replay.
Fresh OS installation and production installer remain untested. The installed
Linux [terminal suite](../lab/pair/clients/terminal.blood) checks that new
evidence hides stored answers before and after restart without new attempts
or provider traffic while an unrelated answer stays visible.

## Measure installed startup

The Linux `storage` suite times first paired launch and restart from spawn
through ready frame and helper PID lookup, with intake initialized and no
helper ownership database on first launch. It sums `/proc/PID/statm`
resident bytes for daemon, helper and context reader at each ready frame,
excluding supervisor and receiver; shared pages can count more than once.
`complete` reports peak summed RSS strictly inside the first timed reply
through saved confirmation, excluding endpoint ties, PID 1, TLS host and
reply sink. The 10 ms sampler can miss short spikes; confirmation snapshot is
separate after timing stops.

## Check the installation switch

The Linux `storage` suite cuts the checkout archive after the first 512 bytes
of the helper; GNU tar must fail while `current` still selects the original
root. Two copies of one build are staged in different roots; all restarts and
switches use that build. Synthetic status hides answers with missing input
snapshots; never run earlier binaries on upgraded state. A partial stage and
uncommitted `next` link leave the original selected. With the writer held,
the test starts through `current`, verifies the original executable, switches
`current` by rename and releases the writer. Restart and rollback must select
both executables together, keep the instance and finish a fresh request.

On first launch from the new root the test kills the dispatcher after claim
and before inference, waits for helper exit and checks the restarted
dispatcher rejects the old owner's command and same claim. It checks the
first answer through the daemon and helper journal for the same session,
attempt and prompt; replaying the first delivery returns `duplicate`, leaves
attempt count unchanged and makes no provider request. Fresh approval permits
one second inference and rollback finishes one more. The supervisor checks
it and the ledger receiver alone occupy the private PID namespace, unmounts
shared directories and removes only the staged copy. This assumes a trusted
supervisor and does not test production cleanup, schema changes, power loss
or package authentication.

## Run the installed pair

Use `broski --pair BINDING` only in the [isolated Linux lab](../lab/pair/).
Install the [launcher and helper](../helper/README.md) at `/broski-launcher`
and `/broski-helper` in the disposable root. Reserve `/state` owned by the
service user with mode `0700`; keep the daemon database in a separate private
working directory. Mount procfs in a fresh PID namespace and expose only
loopback, using synthetic data and the `synthetic/fixture` provider; keep
paired mode for that database.

The [launcher](../helper/launcher.c) requires Linux x86-64, Landlock ABI 3
or newer and seccomp filters; policy setup failure reports `unavailable`
before the SDK starts. Only `/state` permits file writes. Keep authority
files, receiver evidence and aliases outside helper state and runtime paths;
see the [boundary and limits](../helper/README.md#supervised-storage).
On macOS the installed daemon runs offline; the `local` suite checks that
supervised startup and private registration refuse before opening state.
`mise run lab-build` builds `lab/native/pairing-fixture` on macOS for native
pairing commands and loopback stubs only; it cannot start a supervised
helper. Track Mac helper isolation in
[#158](https://github.com/altaywtf/broski/issues/158).

- After `claim`, send `think` with same attempt and empty destination/text.
  `queued` means saved; `turn` inspects session, prompt, admission and result.
  While `running`, `nudge` accepts one steering input in `text`; durable
  corrections need a new intake revision. A pending request may return `busy`
  before reservation; retry only if still running.
- `proposed` needs another decision on the control pipe. Send `review_tool`
  with attempt and empty destination/text; `proposal.text` names instance,
  principal, grant generation, revision, tool call, arguments and
  destination. Only synthetic `record({})` is supported.
- Authorize with `approve_tool`, that exact string in `text` and empty
  destination. `authorized` allows one `send` for 60 seconds; repeated
  decisions return `duplicate` without extending. Leave pending if the
  approver is unavailable; receiver hold survives expiry and restart. Verify
  the receiver record before `confirm` or `failed`.
- The test ledger returns instance, owner, attempt, event, revision and proof;
  the launcher submits `recorded-INSTANCE-OWNER-ATTEMPT-EVENT-REVISION-HEX`
  or `absent-...` with the original 32 hex digits, including older entries.
  The launcher obtains authentic evidence; the daemon checks misrouting.
- `idle` records local SDK clearance; supply independent cessation via
  `ended`. The
  [pair recovery fixture](../lab/pair/clients/conversations.blood) checks the
  stalled worker still runs after local idle, then releases and reaps it
  before `ended`; both interrupt orders check saved proof and count requests.
  Restart cancels unfinished prompts without resubmission.
- If the helper exits or sends malformed output after `ready`, keep the
  control pipe open, read `status`/`turn` or request `stop`, and wait for
  `saved` before treating admission as durable. While absent, `think`/`nudge`
  return `unavailable` and `send` returns `stale`. Restart in paired mode;
  child exit proves neither remote cessation nor a receiver outcome.
- A recovered proposal blocks approval until reconciliation. If transport
  never started, verify the receiver independently and send `absent` with
  original attempt and proof. Empty inbox or missing receipt cannot prove
  nonexecution; check `turn` for `reconciled`.

## Final reply recovery

`mise run recovery` runs the [installed receiver](../lab/native/coordination/replies.blood);
`mise run replay` generates [delivery orders](../lab/replay/replies.tear.ts).
The Linux [paired answers suite](../lab/pair/coordination/replies.blood)
delays acceptance across restart and returns an old receipt on a different
connection. Use synthetic data in a private directory; the receiver listens
on `reply.sock`. `--pair-replies-test BINDING` enables automatic delivery for
paired chat; completing a scheduled occurrence does not authorize a
notification and its answer stays private. `--replies-test BINDING` steps one
worker across crash boundaries. Both use the writer lock and contact no
remote service. The daemon hides answers while context is checked; only the
current attempt can send after it succeeds.

Check `delivery` in private `status` or `turn`. A `held` reply may already
have reached its audience; restart preserves it and only a complete matching
acceptance confirms it. This receiver cannot prove nonexecution; keep the
hold if the response is lost. `confirm` and `absent` apply only to proposals;
a sender detecting stop, correction or lost permission before sending records
`cancelled`. A held or confirmed reply blocks another approval for that run,
including after restart with `--pair`; use a new revision for correction.
Plain `--daemon` refuses a database with paired turns.

## Recover deadlines

Use the trusted daemon pipe to set a schedule starting at revision 1 and
supply the next revision on each edit, using the current `ready.owner`.

```json
{"v":1,"op":"schedule","owner":123,"id":7,"revision":1,"zone":"Australia/Lord_Howe","local":1775353500,"period":86400,"text":"inspect"}
```

`local` encodes calendar fields as Unix seconds **as if UTC**; the example is
April 5, 2026 at 01:45 in Lord Howe. Blood resolves the earlier instant in a
fold, moves a missing time forward by the gap (02:15 becomes 02:45) and uses
the original local time next day. Invalid zone data returns `zone_error`;
restore and submit a new revision if a wake enters that state.

- `period` zero runs once; below 86400 counts elapsed seconds; whole days up
  to 365 follow the local calendar. After sleep each recurring schedule
  queues only its latest due occurrence.
- `schedule_status`/`schedule_wake` use `status` fields with positive
  schedule ID and revision. Decode status `text` for `due`, `cursor`, `held`
  and current `event`; `last_event` retains latest work ID across edits.
  Scheduled cases use negative IDs to stay separate from intake cases.
- `schedule_stop` takes `schedule_status` fields and exact schedule revision,
  even when `event` is null. `schedule_stopped` disables future wakes and
  dispatch for that revision; stop the work ID to interrupt a worker.
- A wake commits occurrence, pending work and cursor together; only latest
  work for the current revision dispatches, with approval, claim and send
  still applying. An uncertain send holds the schedule across edits until
  receiver evidence; confirmed instants advance the cursor without queuing
  another run, and unsent work can reschedule. Each wake checks principal
  and audience pinned by the account's first delivery; stopping latest work
  stops recurrence for that revision.
- The daemon checks the control pipe before each automatic wake and rechecks
  deadlines at least once per second when idle. `--daemon-test` disables
  automatic wakes and accepts a test `clock` frame with Unix seconds in
  `now`. See [clock fixtures](../lab/native/coordination/deadlines.blood) and
  run `mise run deadlines`.

## Replay a receipt

Run `mise run replay` to exercise the packaged binary with [Tear](https://github.com/anomalyco/tear).
`intake:`, `recovery:`, `deadlines:` and `due:` models reorder deliveries,
replies, stops, corrections, jumps, rollbacks and restarts; each has a
negative control deleting its proposed effect. The original lab model uses
the no-argument protocol: one synthetic message per fresh directory,
separate directories per instance and message IDs from 1 through 2⁶³−1.
Intake commits receipt and work together; repeating an ID returns `duplicate`
even after restart. Unsent work reopens as `pending` and resumes with `wake`;
uncertain sends reopen as `hold`; late completions return `stale`. Tests
check process termination with OS caches intact; power loss is untested.
Invalid receipts or failed writes report `unavailable` until repaired.

Tear reorders delivery, worker completion and `SIGKILL` plus restart; CI
requires shrinking to delivery and restart, reproducing twice and passing
with the receipt intact. Use `mise run replay TOKEN` with a failure token;
keep `drop:` to repeat deletion or remove it for the intact database. Exit
codes: `0` passed, `1` failed, `2` unavailable including invalid tokens.

## Benchmark the installed binary

`mise run verify` checks [work budgets](../lab/bench/main.blood) and exact
stdio responses in CI; restart repeats a message and requires `duplicate`
without another request. Controls corrupt frames (including duplicate JSON
keys and non-LF separators), check SIGTERM cleanup and compare measured CPU
with the child's reported CPU.

On a quiet machine, save JSON outside the checkout:

```sh
mise run bench > /tmp/calibration.json
mise run bench ./baseline ./candidate > /tmp/comparison.json
```

Tool versions describe the local environment; `BLOOD_CC` selects Clang and
unavailable versions appear as `null`. Calibration installs two copies of one
build, expects no regression, then delays candidate stdin by 50 ms before
input or EOF on each launch; all three cases must detect it. Comparison exits
1 if the candidate loses at least 11 of 12 pairs in a case and its median
paired wall-time ratio is at least 1.15; hosted CI skips timing decisions.
Each round checks both binaries before alternating AB/BA and uses fresh state;
wall time sums launch through process group exit and invalid samples abort
before printing.

Use trusted offline builds only. Each launch starts a new session and process
group; helpers must stay there and parents must wait. The driver checks
launch IDs, rejects leftovers and kills the group on interruption. `starts`
counts launches; `RUSAGE_CHILDREN` reports aggregate CPU including waited
descendants. Linux requires `/proc/thread-self/children` and child subreaper
support; the driver adopts, kills and rejects abandoned descendants including
changed sessions but cannot observe every group change or count reaped
helpers. macOS supports single-process candidates only; `/usr/bin/sandbox-exec`
denies child creation and its cost is included. Run `verify` and `bench`
outside another `sandbox-exec` invocation (nested launchers can exit 71) and
compare binaries on the same machine with the same launcher.
