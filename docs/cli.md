# Standalone terminal and daemon

For the plugin, follow [Keep an existing OpenCode conversation](opencode.md).

Start in a checkout with [mise](https://mise.jdx.dev/), Clang, `ar`,
`curl`, `unzip` and libcurl 7.80+ with HTTPS and development headers.
On Ubuntu 24.04, install `libcurl4-openssl-dev`. On macOS, install the
Xcode Command Line Tools. Review `mise.toml` before running `mise trust`.

When running from a private instance directory, use the path to your build
(for example, `../broski`) wherever the examples say `broski`.

## Live text chat (Linux)

Live chat requires a running OpenCode 2.6.7 service signed in to OpenAI
with access to `gpt-6.3-astra`. From the checkout:

```sh
mise trust
mise install
mise run talk-build
./broski talk
```

Each line sends the conversation to OpenAI through OpenCode. Keep sensitive
information out of prompts. Review the permissions for
[tools](#tools-in-interactive-chat-linux) and
[recurring GitHub checks](#ongoing-responsibilities-linux).

Enter sends one message. Pasting several lines sends each as a separate
turn. For a single multiline question, pipe up to 8,192 bytes:

```sh
printf 'Summarize in one sentence:\nThe ferry leaves at noon. Boarding closes at 11:50.\n' | ./broski talk
```

Interactive messages are limited to 4,094 bytes. Broski resends completed
turns with each question until the 64 KiB request limit. `/new` clears
that history. `/quit` or Ctrl-C exits. Interrupting closes the local
client; the provider may still finish the request.

The `broski-talk` executable must sit beside `broski`. It uses OpenCode’s
local text generation API with `openai/gpt-6.3-astra`. It has no fallback
model. If the service is unavailable, start your signed-in OpenCode service
and try again. Broski keeps this history in memory only. Clearing it
cannot remove data already sent to OpenCode or OpenAI.

## Live investigations (Linux)

Use the [live chat build and login](#live-text-chat-linux). OpenCode
discovery uses an absolute `XDG_STATE_HOME`, or `$HOME/.local/state` when
unset. From the checkout, start a private instance:

```sh
mkdir -m 700 pilot
cd pilot
../broski init
../broski daemon --live
```

In another terminal, from `pilot`:

```sh
printf '[run-17 / test] Expected 8 rows, got 7.\nWhich step failed? Quote the evidence.\n' | ../broski chat 7 101 --think
../broski recent
../broski inspect 7
```

Use synthetic text only. `--think` authorizes one request through the
signed-in local OpenCode service to `openai/gpt-6.3-astra`. The prompt
contains the submitted text. There is no automatic history, log retrieval
or tool access. Without `--think`, the text stays local. The daemon saves
the request before contacting OpenCode. A `queued` receipt lets you close
the client. Keep the daemon running until the answer arrives. If a reply
was lost, check `inspect` before asking again. The provider may still be
working.

One live request runs at a time. A second case may return `busy`.
Answers must fit 2,048 UTF-8 bytes and 3,072 bytes when JSON encoded.
`live_queued` and `live_running` indicate work in progress. Check `inspect`
for the answer or the reason work stopped. `live_unknown` means the request
may have reached the service. Restarting or repeating the same event
does not send it again. To authorize a new attempt, supply the whole
question again with `broski correct 7 1 102 --think` on revision 1.
To cancel instead, run `broski stop 7 1`. A saved stop hides the answer
and blocks further dispatch for that revision. It cannot retract a prompt
already sent. Restart with plain `broski daemon` to inspect saved work
without enabling inference.

## Ongoing responsibilities (Linux)

Start `broski daemon --live` in a private instance. Make sure the daemon
has a trusted `gh` on its PATH, signed in with Actions read access. In a
second terminal, open `broski talk` in the same directory and ask:

> Keep an eye on GitHub Actions in owner/repo. Tell me what fails.

Check the repository, interval and duration. Enter the code to grant
recurring reads, or press Enter to decline. Only the initial conversation
uses OpenCode. The daemon checks immediately and then at most once every
five minutes for seven days. Up to eight repositories can be active.
Closing chat or clearing its history leaves approved checks running.
Restart `broski daemon --live` in the same directory after a reboot.
A plain daemon pauses checks. Time spent offline counts toward expiry.

Each check looks at the latest failed run. Failures updated before
approval are ignored. Multiple failures between checks can be missed.
For an unseen run and attempt, Broski reads one job using the limits
below. Local rules identify possible causes. A verified finding appears
in open chat or when you return. Three consecutive unsuccessful checks
trigger one warning per responsibility. No logs or findings go to the
model. A crash after display but before acknowledgment can repeat an update.

Use `/responsibilities` to see active IDs and expiry times. Use `/stop 1`
to revoke responsibility 1, even with the plain daemon. Both commands
stay local. You can also ask in chat to stop watching a named repository.
To change targets, stop the old responsibility and approve the new one.
Stopping or expiry hides pending updates. Saved findings remain in the
instance database. A request already received by GitHub cannot be recalled.

## Tools in interactive chat (Linux)

Start `broski talk` in a [private instance](#offline-terminal) with the
daemon running. Ask in your own words, for example:

> Investigate the latest failed GitHub Actions run in owner/repo.

OpenCode receives the question, including the repository name. If the
model proposes a tool, Broski shows its scope. Check the target and type
the displayed code to approve once, or press Enter to decline. If another
line is already waiting, Broski skips the tool and processes that message.
Piped input
and `--think` cannot approve tools. The approval, raw log and finding stay
out of model history. Follow-up messages include only the original question
and a note about whether a result was displayed. Retrying requires fresh
approval. Clearing chat with `/new`
leaves saved cases in the instance.

The GitHub reader uses a trusted `gh` on your PATH (tested with GitHub CLI
2.108.0). Sign in to github.com with Actions read access. The latest failure
may predate a successful run. To specify one run, include its numeric ID
and attempt in your question. Broski checks the first
failed job among the first 100 jobs, reads its full log and rechecks the
run before saving. A newer attempt invalidates the old one during that
check. A saved finding is a snapshot. Nothing watches for later changes.

The client uses four GitHub API GET commands, with a shared 30-second
deadline and a 2 MiB limit per response. Missing or oversized logs, partial
reads and mismatched metadata produce no finding. The first failed step
comes from GitHub. The suggestion comes from fixed markers anywhere in
the job log and can be wrong. Follow the job link to confirm the cause.

The GitHub job ID doubles as the local case and event ID. Chat shows the
finding directly. `broski inspect JOB` shows it in `request` after restart.
Approving another check reads GitHub again but saves no duplicate. A
conflicting case is never overwritten. The local record includes the
repository, commit, IDs and diagnosis. Keep the instance private.
A stopped or corrected case withholds the original finding on replay.
Raw logs stay out of the case. Ctrl-C interrupts
the foreground check; if interrupted during save, inspect the job ID.

## Offline terminal

Use synthetic data only. The terminal starts without a provider or helper.
Offline chat saves work locally. It never sends a message or runs a model.

Run `broski` in a terminal for usage. Empty stdin exits without creating
state. Nonempty piped input with no arguments selects the legacy lab.

The offline daemon runs on Linux and macOS. The [first build](lab.md#run-the-lab)
downloads dependencies. You can disconnect after setup. From the checkout:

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

`doctor` reports `Offline` and exits 1 before startup. Run the daemon
in the foreground:

```sh
"$binary" daemon
```

While holding the writer lock, `init` and `daemon` print messages such
as `Ready.` only if stdout can accept them immediately.
Check readiness with `status` in a second terminal from the same `offline` directory:

```sh
../broski status
../broski doctor
```

`Online` means the daemon answered and verified access to the instance.
`status` reports uptime and the age of the SQLite snapshot at display time.
The daemon timestamps a fresh read of committed ownership and grant state
for each request. `doctor` also reports local directory and identity checks.
Neither client opens SQLite. Offline checks cannot confirm database integrity
or grant validity.

- Exit 0: setup succeeded, a read succeeded, or the daemon confirmed a commit.
- Exit 1: the initialized instance has no listening daemon.
- Exit 2: check the reported problem before retrying. A busy writer can
  mean a daemon is already running. A rejected identity can mean you mixed
  files from different instances.

Stop the foreground daemon with Ctrl-C. Restart in the same directory.
The next daemon checks the old socket under the writer lock. It removes
only a stale socket. Leave the lock file in place.

## Recover a terminal case

The [Blood](https://github.com/anomalyco/blood) daemon saves each request
and its pending work in one SQLite transaction. A repeated request gets
the original receipt. The [reasoning helper](../helper/README.md) runs in a
separate process, so its exit leaves the daemon available for status and
cancellation.

A saved stop prevents new work. It takes separate evidence to know whether
a remote action finished. The [recovery tests](../lab/integrated.md) kill
processes between those steps.

After restarting the daemon, use `recent` from the same instance directory.
Pick a `case_id` by the preview, then inspect that case:

```sh
../broski recent
../broski inspect 7
```

`recent` shows up to eight cases, newest submission or correction first.
It checks the last 2,048 terminal deliveries. Each entry includes the
current revision and up to 48 characters of the submitted text. Neither
command includes private conversations or linked sessions. Access requires
the terminal grant that recorded the revision.

`inspect` reads the latest revision in one snapshot. `request` contains
the submitted question and any evidence you pasted, including source labels.
Broski does not independently verify that text. An empty `request` means
the evidence is no longer current or is pending. An empty `answer` means
there is no answer eligible for display. Check `next` and `reason` before
acting. For example, `turn: none` on a plain offline request leaves the
decision with you. To correct revision 1 and then stop the new revision:

```sh
printf '[example-run-18 / publish] Upload failed.\nWhich step failed? Cite the supplied line.\n' | ../broski correct 7 1 102
../broski inspect 7
../broski stop 7 2
```

`waiting_for_storage` with `saved: 0` means the daemon admitted a stop
and has yet to commit it. A positive `saved` timestamp confirms local
cancellation. `remote: not_dispatched` means the case has no dispatch
through this revision. `unknown` can include earlier work still running
remotely, even after a local stop. Check before authorizing another attempt.

Both commands use the same display checks as answers. Keep output private
and discard incomplete lines. `missing` can mean the case is outside the
current grant. If the daemon is offline, start it and run `recent` again.

## Follow a case

Supply a case number and a unique event number. Put the text on stdin.
In the example, case 7 starts with event 101 at revision 1.

```sh
echo 'check rain' | ../broski chat 7 101
../broski status 7 1
echo 'check wind instead' | ../broski correct 7 1 102
../broski status 7 2
../broski stop 7 2
```

Use positive decimal IDs up to 2⁶³−1. Keep the event number, text, case,
expected revision and inference choice together until you receive a receipt.
After a lost reply, retry **that same command**. `duplicate` returns the
original revision. The daemon records the original `--think` choice at
intake. Later operator actions cannot change it. `conflict` means the
request differs or the event predates this record. Check status before
retrying events from an older build. `busy` permits a retry. `stale` means you should check
the current revision before submitting a new event.

`correct` takes the expected revision before the new event number.
Only one competing correction can advance that revision. The daemon saves
the new intent and cancellation of older revisions together. It hides old
answers and asks the helper to interrupt obsolete work and clear pending
inputs. A replacement always uses a fresh session.

Each case accepts up to 256 revisions. Use up to 2,048 UTF-8
bytes of text, within a 4,096-byte encoded request. This limit reserves
16 digits for the daemon owner across restarts. The CLI strips one
final LF. It reads a line interactively or piped input through EOF.

In synthetic mode `--think` must also fit the helper's 4,096-byte frame, including JSON
escaping, identifiers and the final LF. The daemon reserves the maximum
attempt width only when approval must wait. If the frame is too large,
`invalid` leaves the current revision and its turn intact.

`stop` covers the named case through the supplied revision. While the CLI
is displaying an answer, a competing stop may briefly return `busy`.
The stop client retries before admission within its six-second deadline.
The CLI prints
`Stopping. Waiting for storage.` on stderr after admission. It uses fresh
status connections to check for the committed `saved` timestamp. Closing
the client or reaching its six-second deadline leaves the stop queued
while storage is busy. A daemon crash before commit can lose
the admission. After a disconnect or timeout, check `status CASE REV`.
Repeat the stop if `saved` is zero and the daemon has restarted.

Case status reports the committed snapshot age in `age_ms`. A
`waiting_for_storage` state is an in-memory fence. `idle` is 1 when local
turns have cleared, 0 when clearance is pending, and −1 without a helper
turn. A lost helper proves no cessation. `remote` stays `unknown` until
independent confirmation. `receiver: unresolved` survives cancellation.
The terminal cannot supply receiver evidence.

For a case with an answer, the client waits for stdout capacity and asks
the daemon again. It opens the existing database to check for a concurrent
commit and fence one nonblocking write. It never saves changes. A changed
snapshot or clock second requires a fresh read. Discard incomplete lines
and check the exit code.

## Synthetic private registration

For the isolated Linux lab, start with `broski init`. The synthetic HTTPS
fixture supplies `poll-ca.pem` and a loopback port. Run
`broski pair --loopback PORT` and send the displayed phrase in the
intended private conversation. It must appear once in the first batch
of up to 100 pending updates. Setup excludes pending messages it sees
in that conversation. If a previous attempt failed, send the new phrase.
Confirm progress sharing in the terminal. This stores the verified endpoint
and grants together. It needs no configuration file or setup daemon.

Run `broski daemon --synthetic-private` to start polling. The daemon runs
the blocking HTTPS client in a separate process. `broski status` reports
when that process exits or reasoning stops. Three consecutive polling
failures pause the worker. Restart the daemon with current consent to resume
from the pending queue. If status warns about missing messages, check
the original chat. A successful poll cannot recover expired updates.
After consent withdrawal, use `broski daemon --synthetic` for local
commands. Pairing by phrase requires a new instance.
The [installed test](../lab/pair/clients/automatic.blood) keeps the HTTPS
fixture and recording receiver outside the daemon.

### Manual clock tests

The [installed fixture](../lab/native/telegram/clients.blood) runs `broski init`, then
`broski daemon --setup-synthetic`. Setup holds the writer and polling locks.
It verifies the loopback bot and the first pending private update against
the [fixture configuration](../lab/native/telegram/fixture.blood). It leaves the
update pending. A foreign first update blocks setup.

Check the target in `poll.json` before running `broski pair --synthetic`
in a private second terminal. Type `share progress`
to allow this terminal to see revision, progress and delivery state for
new cases from that conversation. Stop the setup daemon before polling.
Send commands after the confirmation second. Polling skips earlier messages
and messages from that same second, including the pending setup update.
This synthetic check assumes synchronized clocks.
Repeating confirmation preserves pending commands and cannot restore a
revoked registration. Only the initial verification message is excluded by
identity, even if its timestamp is ahead of the local clock.

To let both clients read, change and undo reply preferences, type
`share progress and preferences` instead. Sharing progress alone leaves
preferences private. Repeating `share progress` does not revoke existing
permissions.

## Reply length

In the paired private chat, send `Use short replies for this agent.`
The confirmation states the scope. Send `Show a reply.` to see the
current draft status, or `Make this reply detailed.` for one reply.
Every length keeps the review warning.

Send `Why this reply length?` to get the current reference. To reverse a
short setting, send `Undo my short setting. Reference: TOKEN` with the
returned token. For an inferred choice, use
`Reject inferred short replies. Reference: TOKEN`. Substitute `detailed`
for `short` when needed. A stale reference cannot change the new choice.

From the instance directory, ask why and use the returned `reference`
to undo that exact setting:

```sh
printf '%s\n' 'Why this reply length?' | broski preference
printf '%s\n' 'Undo my short setting.' | broski preference 41 "$reference"
```

Choose a fresh positive event ID for each change. Retry with the same
ID and text. To correct or withdraw feedback, append the original event
ID and the `revision` returned by the last successful change:

```sh
printf '%s\n' 'I liked the short reply.' | broski preference 51
printf '%s\n' 'Withdraw my feedback.' | broski preference 52 51 1
```

In private chat, edit the original feedback message to say
`Withdraw my feedback.` A new message cannot identify which observation
to withdraw.

The [preference rules](../lab/preferences.md) also apply to private chat.
The synthetic receiver records preference confirmations separately from
investigations. A lost receipt leaves the confirmation on hold.

## Follow private work

Use `broski follow latest` to get the newest shared case. Use
`broski follow before REFERENCE` for the preceding visible case and
`broski follow REFERENCE` to check the same case again. The reference
only works in this instance. Discard incomplete output lines.

The [Linux fixture](../lab/pair/clients/follow.blood) starts `daemon --synthetic-private`
after pairing. The registered sender requests one synthetic investigation
with `/think TEXT` in the verified private chat. Ordinary messages create
pending cases. Preference commands use the same recording receiver
without starting an investigation. A missing receipt leaves delivery `held`.
The terminal can follow the case but cannot change it. For `uncertain`
delivery, check the original conversation before taking further action.
Repeating a request could send the same answer twice. The lab receiver
cannot reconcile a missing receipt.

If the private receiver is offline, the daemon tries to connect up to
three times. `follow` shows `retrying` between attempts. The daemon
rechecks permission and evidence before writing. After
three failed connections, `follow` shows `paused` with delivery
`cancelled`. A crash during a retry leaves delivery `held`.

`approval_required` means the private investigation stopped at a tool
proposal. Editing that request cannot clear the proposal. The private
client cannot approve tools. Send a new `/think`
request for an answer that does not require the action.

Edit the original private message to correct its case. The newest edit
wins, with the update ID breaking ties within a second. An edit can
request a replacement only when both the original and the newest text
start with `/think ` under the same grant. Removing the prefix retires
the investigation. Restoring it on an originally authorized investigation
requests a new turn. Receipts stay with the revision that sent the reply.

If selected evidence changes during a private investigation, the daemon
interrupts the old turn and waits for the helper to report idle. It can
start one fresh turn for that revision while the original grant is current
and no delivery or tool outcome is in doubt. Restarting the daemon does
not reset this limit. If the evidence changes again, `follow` shows
`paused`. Check the original conversation before requesting more work.

If evidence changes after generation, the same limit applies once the
worker cancels an unsent answer. A held or confirmed reply blocks another
attempt. A restart can continue a replacement claim until the daemon
starts opening its helper session. Once session creation may have begun,
the daemon leaves an interrupted creation paused.

The fixture runs a separate poller with injected clock ticks and a recording
receiver. Restarting the daemon alone does not restart these processes.

## Synthetic Linux lab

Use `broski daemon --synthetic` only in the [isolated installation](../lab/pair/clients/terminal.blood)
with the [confined helper](../helper/README.md) and loopback fixture.
Restart the synthetic pair with the same build and mode. Status hides
saved answers that lack an input snapshot. Never run earlier binaries
on upgraded state: they can show stale replies.

Request one synthetic turn by appending `--think` to `chat` or `correct`:

```sh
echo finish | /broski chat 8 103 --think
/broski status 8 1
```

Read `turn` and `answer` through status. Only a current eligible answer
is visible. `no_helper` leaves no new event. A correction with `--think`
can return `queued` while `turn` is `waiting`. The daemon waits for local
clearance and receiver reconciliation before approving the new turn.
It accepts up to 32 waiting corrections. A restart expires waiting requests.
Check the current revision and submit a fresh correction with `--think`
to authorize another turn. A duplicate never renews authority.

### Recover a blocked case

Local idle can leave a tool call open. `receiver: proposal` means a call
still needs reconciliation. `receiver: unresolved` means the daemon recorded
a handoff and lacks the outcome. Both block further approvals in the case.
Keep the original attempt and receiver records. Never resend to check.

The terminal cannot send or supply evidence. In the isolated lab, stop
the daemon and use the [operator recovery fixture](../lab/pair/clients/terminal.blood)
with the original instance and the `terminal` binding. For an unsent
attempt, verify the receiver sealed its absence. For a handoff, inspect
the receiver ledger for the original outcome. Reconcile the exact attempt
and wait for `reconciled` before restarting the terminal daemon. If evidence
is missing, leave the case blocked. A receipt does not prove remote cessation.

## Keep the instance private

Use a new directory owned by your effective user with mode `0700`.
Keep its parents trusted. Reserve it for the terminal. Keep the database,
`broski.local` identity record and `broski.writer` together. Never copy
an active instance or run another writer alongside the daemon.

Run `init` again only while stopped. It checks the existing identity and
grant. It cannot restore revoked access. If initialization was interrupted
and the record is missing, use a fresh directory for a new synthetic test.

Keep SQLite in WAL mode. If an external writer leaves a hot rollback
journal, SQLite needs write access to recover it. Setup and startup refuse
to modify a database whose identity they cannot read. Preserve the database
and its sidecars together for offline recovery.

Both ends check the operating system's peer UID. The client checks the
instance and current daemon owner before sending a command. On Linux it
also passes a read-only descriptor for the current `broski.local` over the
socket. The helper cannot open that file. Other processes with your UID
and access to the private directory share your authority.

Run `mise run local` and `mise run cases` from the checkout to exercise the installed commands.
`mise run replay` includes the terminal disconnect and restart model.
Keep the `terminal:` prefix when replaying a failure.
The [foreign peer fixture](../lab/native/terminal/peer.blood) runs only in disposable Linux CI.
