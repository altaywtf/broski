# Standalone terminal and daemon

For the OpenCode plugin, follow [Keep an existing OpenCode conversation](opencode.md).

Run `broski` in a terminal with no arguments for command usage. `broski
--help` only prints standalone usage and exits 2. Use `broski doctor`,
`broski status`, `broski inspect` and `broski brief` for current diagnostics
and saved state.

Start in a checkout with [mise](https://mise.jdx.dev/), Clang, `ar`, `curl`,
`unzip` and libcurl 7.80+ with HTTPS and development headers. On Ubuntu
24.04 install `libcurl4-openssl-dev`; on macOS install the Xcode Command Line
Tools. Review `mise.toml` before `mise trust`. In a private instance
directory, use the path to your build (for example `../broski`) wherever the
examples say `broski`.

## Live text chat (Linux)

Live chat uses the pinned OpenCode SDK 2.6.7 and a signed-in local OpenCode
service with access to `gpt-6.3-astra`; it does not check the service version
at runtime. From the checkout:

```sh
mise trust
mise install
mise run talk-build
./broski talk
```

Each line sends the conversation to OpenAI through OpenCode; keep sensitive
data out of prompts. Review permissions for
[tools](#tools-in-interactive-chat-linux) and
[recurring GitHub checks](#ongoing-responsibilities-linux). Enter sends one
message; pasted lines send separately. For one multiline question pipe up to
8,192 bytes:
`printf 'Summarize in one sentence:\nThe ferry leaves at noon.\n' | ./broski talk`.
Interactive messages are limited to 4,094 bytes; Broski resends completed
turns until the 64 KiB request limit. `/new` clears history; `/quit` or
Ctrl-C exits, and interrupting closes the client while the provider may
still finish.

`broski-talk` must sit beside `broski`. It uses OpenCode’s local text API
with `openai/gpt-6.3-astra`, has no fallback and keeps history in memory
only; clearing it cannot remove data already sent. If the service is
unavailable, start your signed-in OpenCode service and try again.

## Live investigations (Linux)

Use the [live chat build and login](#live-text-chat-linux). OpenCode
discovery needs an absolute `XDG_STATE_HOME`, or `$HOME/.local/state` when
unset. Start a private instance and daemon:

```sh
mkdir -m 700 pilot
cd pilot
../broski init
../broski daemon --live
```

In another terminal from `pilot`:

```sh
printf '[run-17 / test] Expected 8 rows, got 7.\nWhich step failed? Quote the evidence.\n' | ../broski chat 7 101 --think
../broski recent
../broski inspect 7
```

Use synthetic text only. `--think` authorizes one request to
`openai/gpt-6.3-astra` with the submitted text; without it text stays local.
There is no automatic history, log retrieval or tool access. A `queued`
receipt lets you close the client; keep the daemon running. After a lost
reply check `inspect` before asking again. One live request runs at a time;
another case may return `busy`. Answers fit 2,048 UTF-8 bytes (3,072 JSON
encoded). `live_queued`/`live_running` mean work in progress;
`live_unknown` means the request may have reached the service, so restarting
or repeating does not resend it. Authorize a new attempt with the full
question and `broski correct 7 1 102 --think` on revision 1, or cancel with
`broski stop 7 1`; a saved stop hides the answer and blocks dispatch but
cannot retract a sent prompt. Plain `broski daemon` inspects saved work
without inference.

## Ongoing responsibilities (Linux)

Start `broski daemon --live` in a private instance with a trusted `gh` on
PATH signed in with Actions read access. In a second terminal open
`broski talk` there and ask, for example:

> Keep an eye on GitHub Actions in owner/repo. Tell me what fails.

Enter the code to grant recurring reads or press Enter to decline. Checks run
immediately and then at most once every five minutes for seven days, with up
to eight active repositories. Closing chat or clearing history leaves checks
running; restart `broski daemon --live` in the same directory after reboot.
A plain daemon pauses checks and offline time counts toward expiry.

Each check reads the latest failed run; earlier failures are ignored and
multiple between checks can be missed. Findings appear in open chat or on
return; three consecutive failed checks trigger one warning per
responsibility. No logs or findings go to the model, and a crash after
display can repeat an update. `/responsibilities` shows active IDs and
expiry; `/stop 1` revokes responsibility 1 even with the plain daemon. Both
work locally, as does asking in chat to stop watching a named repository.
To change targets, stop the old responsibility and approve the new one.
Stopping or expiry hides pending updates; saved findings remain, and a
request already received by GitHub cannot be recalled.

## Tools in interactive chat (Linux)

Start `broski talk` in a [private instance](#offline-terminal) with the
daemon running and ask in your own words, for example:
`Investigate the latest failed GitHub Actions run in owner/repo.`

OpenCode receives the question, including the repository name. If it
proposes a tool, Broski shows its scope; check the target and type the
displayed code to approve once, or press Enter to decline. If another line is
waiting, Broski skips the tool and processes that message. Piped input and
`--think` cannot approve tools. Approval, raw log and finding stay out of
model history; follow-ups include only the original question and whether a
result was displayed. Retrying needs fresh approval; `/new` leaves saved
cases.

The GitHub reader uses a trusted `gh` on PATH (tested with GitHub CLI
2.108.0) signed in with Actions read access. Include a run ID and attempt to
target one run; otherwise Broski checks the first failed job among the first
100 and reads its full log before saving. A saved finding is a snapshot with
no later watching. Missing or oversized logs, partial reads and mismatched
metadata produce no finding; suggestions from fixed job-log markers can be
wrong, so follow the job link. The job ID doubles as local case and event ID;
chat shows the finding and `broski inspect JOB` shows it in `request` after
restart. Approving another check reads GitHub again without duplicating the
case, and a conflicting case is never overwritten. Keep the instance private;
a stopped or corrected case withholds the finding on replay and raw logs stay
out. Ctrl-C interrupts the foreground check; inspect the job ID if
interrupted during save.

## Offline terminal

Use synthetic data only. The terminal starts without provider or helper;
offline chat saves locally and never sends a message or runs a model. Run
`broski` in a terminal for usage. Empty stdin exits without creating state;
nonempty piped input with no arguments selects the legacy lab.

The offline daemon runs on Linux and macOS. The [first build](lab.md#run-the-lab)
downloads dependencies; you can disconnect after setup. From the checkout:

```sh
mise trust
mise install
mise run setup
mise exec -- blood build -o broski
binary="$PWD/broski"
mkdir -m 700 offline
cd offline
"$binary" init
"$binary" doctor
```

`doctor` reports `Offline` and exits 1 before startup. Run the daemon in the
foreground with `"$binary" daemon`; `init` and `daemon` print `Ready.` only
when stdout accepts it immediately. From a second terminal in `offline`:

```sh
../broski status
../broski doctor
```

`Online` means the daemon answered and verified instance access. `status`
reports uptime and SQLite snapshot age; `doctor` also reports directory and
identity checks. Neither opens SQLite, so offline checks cannot confirm
database integrity or grant validity.

- Exit 0: setup or read succeeded, or the daemon confirmed a commit.
- Exit 1: the initialized instance has no listening daemon.
- Exit 2: check the reported problem before retrying. A busy writer can mean
  a daemon is already running; rejected identity can mean mixed files.

Stop the foreground daemon with Ctrl-C and restart in the same directory.
The next daemon checks the old socket under the writer lock, removes only a
stale socket and leaves the lock file in place.

## Recover a terminal case

The [Blood](https://github.com/anomalyco/blood) daemon saves each request and
pending work in one SQLite transaction; a repeated request gets the original
receipt. The [reasoning helper](../helper/README.md) runs separately, so its
exit leaves status and cancellation available. A saved stop prevents new
work, but only separate evidence shows whether remote work finished; the
[recovery tests](../lab/integrated.md) kill processes between those steps.

After restarting the daemon use `recent` from the instance directory, pick a
`case_id` by the preview and inspect it:

```sh
../broski recent
../broski inspect 7
```

`recent` shows up to eight cases, newest submission or correction first,
checking the last 2,048 terminal deliveries with the current revision and up
to 48 characters of submitted text. Neither command includes private
conversations or linked sessions; access needs the terminal grant.
`inspect` reads the latest revision in one snapshot. `request` contains the
submitted question and pasted evidence; Broski does not verify that text.
Empty `request` means evidence is stale or pending; empty `answer` means no
answer is eligible. Check `next` and `reason` first; `turn: none` on a plain
offline request leaves the decision to you. To correct revision 1 and stop
the new revision:

```sh
printf '[example-run-18 / publish] Upload failed.\nWhich step failed? Cite the supplied line.\n' | ../broski correct 7 1 102
../broski inspect 7
../broski stop 7 2
```

`waiting_for_storage` with `saved: 0` means a stop is admitted but not yet
committed; positive `saved` confirms local cancellation. `remote:
not_dispatched` means no dispatch through this revision; `unknown` can include
earlier remote work. Keep output private and discard incomplete lines;
`missing` can mean the case is outside the current grant. If the daemon is
offline, start it and run `recent` again.

## Follow a case

Supply a case number and unique event number with text on stdin:

```sh
echo 'check rain' | ../broski chat 7 101
../broski status 7 1
echo 'check wind instead' | ../broski correct 7 1 102
../broski status 7 2
../broski stop 7 2
```

Use positive decimal IDs up to 2⁶³−1. Keep event number, text, case,
expected revision and inference choice until you receive a receipt. After a
lost reply retry **that same command**; `duplicate` returns the original
revision. The daemon records the original `--think` choice at intake.
`conflict` means the request differs or predates the record; check status
before retrying events from an older build. `busy` permits retry; `stale`
means check the current revision first.

`correct` takes the expected revision before the new event number. Only one
competing correction advances a revision; it cancels older revisions, hides
old answers, interrupts obsolete work, clears pending input and starts a
fresh session. A case accepts up to 256 revisions and 2,048 UTF-8 bytes of
text within a 4,096-byte encoded request (16 digits reserved for the daemon
owner across restarts). The CLI strips one final LF and reads a line
interactively or piped input through EOF. In synthetic mode `--think` must
fit the helper's 4,096-byte frame including JSON escaping, identifiers and
final LF; an oversized frame returns `invalid` and leaves revision and turn
intact.

`stop` covers the named case through the supplied revision. A competing stop
during answer display may briefly return `busy`; the client retries before
admission within six seconds, prints `Stopping. Waiting for storage.` on
stderr and checks fresh status connections for committed `saved`. Closing or
timing out leaves the stop queued; a crash before commit can lose admission.
After disconnect or timeout check `status CASE REV` and repeat the stop if
`saved` is zero and the daemon restarted. Status reports snapshot age in
`age_ms`, `idle` (1 cleared, 0 clearing, −1 no helper turn) and `remote`
(stays `unknown` until independent confirmation); `receiver: unresolved`
survives cancellation and the terminal cannot supply receiver evidence.
Discard incomplete lines and check the exit code.

## Synthetic private registration

In the isolated Linux lab, start with `broski init`. The synthetic HTTPS
fixture supplies `poll-ca.pem` and a loopback port. Run
`broski pair --loopback PORT` and send the displayed phrase in the intended
private conversation; it must appear once in the first batch of up to 100
pending updates, and setup excludes pending messages it sees there. If an
attempt failed, send the new phrase and confirm progress sharing in the
terminal. This stores endpoint and grants together without a config file or
setup daemon.

Run `broski daemon --synthetic-private` to poll with a separate blocking
HTTPS client; `broski status` reports when it exits or reasoning stops. Three
consecutive polling failures pause the worker; restart with current consent
to resume from the pending queue. If status warns about missing messages,
check the original chat; polls cannot recover expired updates. After consent
withdrawal use `broski daemon --synthetic` for local commands; pairing by
phrase requires a new instance. The
[installed test](../lab/pair/clients/automatic.blood) keeps the HTTPS
fixture and recording receiver outside the daemon.

### Manual clock tests

The [installed fixture](../lab/native/telegram/clients.blood) runs
`broski init` then `broski daemon --setup-synthetic` with the
[fixture configuration](../lab/native/telegram/fixture.blood). Check
`poll.json`, run `broski pair --synthetic` in a second private terminal and
type `share progress` or `share progress and preferences`; stop the setup
daemon before polling. Polling skips earlier and same-second messages and
assumes synchronized clocks; repeating confirmation preserves pending
commands but cannot restore a revoked registration. Exact exchanges live in
the fixture.

## Reply length

In paired private chat send `Use short replies for this agent.`; the
confirmation states scope. Send `Show a reply.` for draft status or `Make
this reply detailed.` for one reply; every length keeps the review warning.
Send `Why this reply length?` for the current reference. Reverse with
`Undo my short setting. Reference: TOKEN`, or
`Reject inferred short replies. Reference: TOKEN`; substitute `detailed`
for `short` when needed. A stale reference cannot change the new choice.

From the instance directory:

```sh
printf '%s\n' 'Why this reply length?' | broski preference
printf '%s\n' 'Undo my short setting.' | broski preference 41 "$reference"
```

Use a fresh positive event ID per change and retry with the same ID and
text. To correct or withdraw feedback, append the original event ID and last
successful `revision`:

```sh
printf '%s\n' 'I liked the short reply.' | broski preference 51
printf '%s\n' 'Withdraw my feedback.' | broski preference 52 51 1
```

In private chat, edit the original feedback message to say
`Withdraw my feedback.`; a new message cannot identify the observation. See
[preference rules](../lab/preferences.md) for private chat; synthetic
receivers record confirmations separately and a lost receipt leaves
confirmation on hold.

## Follow private work

Use `broski follow latest` for the newest shared case,
`broski follow before REFERENCE` for the preceding visible case and
`broski follow REFERENCE` to check the same case again. References work only
in this instance; discard incomplete lines. The
[Linux fixture](../lab/pair/clients/follow.blood) starts private polling
after pairing; a registered sender requests one investigation with
`/think TEXT`. Ordinary messages create pending cases; preference commands
use the same receiver without starting work. A missing receipt leaves
delivery `held`; the terminal can follow but not change a case. For
`uncertain`, check the original conversation before acting; repeating could
send the answer twice.

If the receiver is offline the daemon retries up to three times; `follow`
shows `retrying`, then `paused` with delivery `cancelled` after three
failures. A crash during retry leaves delivery `held`; permission and
evidence are rechecked before writing. `approval_required` means a tool
proposal stopped the investigation; editing cannot clear it and the private
client cannot approve tools, so send a new `/think` request needing no
action.

Edit the original private message to correct its case; newest edit wins,
with update ID breaking same-second ties. Replacement requires both old and
new text to start with `/think ` under the current grant. Removing the
prefix retires the investigation; restoring it requests a new turn, and
receipts stay with the revision that sent the reply. If evidence changes the
daemon interrupts the old turn, waits for idle and may start one fresh turn
for that revision; restart keeps this limit and a second change shows
`paused`. A held or confirmed reply blocks another attempt, and an
interrupted helper creation stays paused. The fixture runs its own clocked
poller and recording receiver.

## Synthetic Linux lab

Use `broski daemon --synthetic` only in the
[isolated installation](../lab/pair/clients/terminal.blood) with the
[confined helper](../helper/README.md) and loopback fixture. Restart with the
same build and mode. Status hides saved answers lacking an input snapshot;
never run earlier binaries on upgraded state. Request one synthetic turn
with `chat` or `correct` plus `--think`:

```sh
echo finish | /broski chat 8 103 --think
/broski status 8 1
```

Read `turn` and `answer` through status; only a current eligible answer is
visible and `no_helper` leaves no new event. A `--think` correction can
return `queued` while `turn` is `waiting`: the daemon waits for clearance and
receiver reconciliation, accepts up to 32 waiting corrections, and a restart
expires them. Submit a fresh `--think` correction to authorize another turn;
a duplicate never renews authority.

### Recover a blocked case

`receiver: proposal` means a tool call needs reconciliation;
`receiver: unresolved` means a recorded handoff lacks its outcome. Both block
further approvals. Keep original attempt and receiver records; never resend
to check. The terminal cannot supply evidence: stop the daemon and use the
[operator recovery fixture](../lab/pair/clients/terminal.blood) with the
original instance and `terminal` binding. Verify absence for an unsent
attempt or inspect the ledger for a handoff, reconcile the exact attempt and
wait for `reconciled` before restarting. Leave missing evidence blocked; a
receipt does not prove remote cessation.

## Keep the instance private

Use a new directory owned by your effective user with mode `0700` and
trusted parents, reserved for the terminal. Keep database, `broski.local`
and `broski.writer` together; never copy an active instance or run another
writer alongside the daemon. Run `init` again only while stopped; it checks
identity and grant but cannot restore revoked access. If interrupted
initialization left no record, use a fresh directory for a new synthetic
test.

Keep SQLite in WAL mode; an external writer leaving a hot rollback journal
requires write access to recover it. Setup and startup refuse databases whose
identity they cannot read. Preserve database and sidecars together for
offline recovery. Both ends check peer UID; the client checks instance and
daemon owner before sending, and on Linux passes a read-only descriptor for
`broski.local`, which the helper cannot open. Other processes with your UID
and directory access share your authority.

Run `mise run local` and `mise run cases` to exercise installed commands.
`mise run replay` includes terminal disconnect and restart; keep the
`terminal:` prefix when replaying a failure. The
[foreign peer fixture](../lab/native/terminal/peer.blood) runs only in
disposable Linux CI.
