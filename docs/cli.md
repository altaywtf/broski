# Standalone terminal and daemon

For the OpenCode plugin, follow [Keep an existing OpenCode conversation](opencode.md).

Run `broski` in a terminal with no arguments for command usage. Use
`broski doctor` and `broski status` for current diagnostics; `broski recent`
lists saved cases and `broski inspect CASE` shows one.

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
message; pasted lines send separately. Pipe one multiline question on stdin.
`/new` clears history; `/quit` or Ctrl-C exits, and interrupting closes the
client while the provider may still finish.

`broski-talk` must sit beside `broski`. It uses OpenCode’s local text API
with `openai/gpt-6.3-astra`, has no fallback and keeps history in memory
only; clearing it cannot remove data already sent. If the service is
unavailable, start your signed-in OpenCode service and try again.

## Live investigations (Linux)

Use the [live chat build and login](#live-text-chat-linux). OpenCode
discovery needs an absolute `XDG_STATE_HOME`, or `$HOME/.local/state` when
unset. From the checkout, create a new instance and start the daemon:

```sh
(
  set -eu
  mkdir -m 700 pilot
  cd pilot
  ../broski init
  ../broski daemon --live
)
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
reply check `inspect` before asking again; `busy` means another live request
is running. `live_unknown` means the request may have reached the service,
so restarting or repeating does not resend it. Authorize a new attempt with
the full question and `broski correct 7 1 102 --think` on revision 1, or
cancel with `broski stop 7 1`; a saved stop hides the answer and blocks
dispatch but cannot retract a sent prompt. Plain `broski daemon` inspects
saved work without inference.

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

Each check reads the latest failed run; earlier failures and multiple
failures between checks can be missed. Findings appear in open chat or on
return; no logs or findings go to the model. Use `/responsibilities` to list
active IDs and expiry, or `/stop 1` to revoke one even with the plain daemon.
You can also ask chat to stop watching a repository. Stopping or expiry hides
pending updates; saved findings remain, and a request already received by
GitHub cannot be recalled.

## Tools in interactive chat (Linux)

Start `broski talk` in a [private instance](#offline-terminal) with the
daemon running and ask in your own words, for example:
`Investigate the latest failed GitHub Actions run in owner/repo.`

OpenCode receives the question, including the repository name. If it
proposes a tool, Broski shows its scope; check the target and type the
displayed code to approve once, or press Enter to decline. Piped input and
`--think` cannot approve tools. Approval, raw log and finding stay out of
model history; follow-ups include only the original question and whether a
result was displayed. Retrying needs fresh approval; `/new` leaves saved
cases.

The GitHub reader uses a trusted `gh` on PATH signed in with Actions read
access. Include a run ID and attempt to target one run; otherwise Broski
checks the first failed job among the first 100 and reads its full log before
saving. A saved finding is a snapshot with no later watching. Missing or
oversized logs, partial reads and mismatched metadata produce no finding;
suggestions from fixed job-log markers can be wrong, so follow the job link.
Chat shows the finding and `broski inspect JOB` shows it in `request` after
restart. A conflicting case is never overwritten. Keep the instance private;
a stopped or corrected case withholds the finding on replay and raw logs stay
out. Ctrl-C interrupts the foreground check; inspect the job ID if
interrupted during save.

## Offline terminal

Use synthetic data only. The terminal starts without provider or helper;
offline chat saves locally and never sends a message or runs a model. Run
`broski` in a terminal for usage.

The offline daemon runs on Linux and macOS. The [first build](lab.md#run-the-lab)
downloads dependencies; you can disconnect after setup. From the checkout
with no existing `offline` directory:

```sh
(
  set -eu
  test ! -e offline
  mise trust
  mise install
  mise run setup
  mise exec -- blood build -o broski
  mkdir -m 700 offline
  cd offline
  ../broski init
  ../broski daemon
)
```

`doctor` reports `Offline` and exits 1 before the daemon starts. In a second
terminal from `offline`:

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

## Recover a terminal case

A repeated request returns the original receipt. A saved stop prevents new
work, but only separate evidence shows whether remote work finished.

After restarting the daemon use `recent` from the instance directory, pick a
`case_id` by the preview and inspect it:

```sh
../broski recent
../broski inspect 7
```

`recent` shows up to eight cases, newest submission or correction first.
Neither command includes private conversations or linked sessions; access
needs the terminal grant. `request` contains the submitted question and
pasted evidence; Broski does not verify that text. Check `next` and `reason`
first; empty `request` means evidence is stale or pending, and empty `answer`
means no answer is eligible.

Remote work stays `unknown` until separate confirmation. If a stop does not
show `saved`, check `status CASE REV` and repeat it after reconnecting; a
crash before commit can lose admission. `receiver: unresolved` cannot be
cleared from the terminal; keep missing evidence blocked. `missing` can mean
the case is outside the current grant. Keep output private; if the daemon is
offline, start it and run `recent` again. To correct or stop a case, use the
commands in [Follow a case](#follow-a-case).

## Follow a case

From the instance directory, supply a case number and unique event number
with text on stdin:

```sh
echo 'check rain' | ../broski chat 7 101
../broski status 7 1
echo 'check wind instead' | ../broski correct 7 1 102
../broski status 7 2
../broski stop 7 2
```

Use positive decimal IDs. Keep event number, text, case, expected revision
and inference choice until you receive a receipt. After a lost reply retry
**that same command**; `duplicate` returns the original revision. `conflict`
means the request differs or predates the record; check status before
retrying events from an older build. `busy` permits retry; `stale` means
check the current revision first.

`correct` takes the expected revision before the new event number. A
competing correction cancels older revisions, hides old answers, interrupts
obsolete work, clears pending input and starts a fresh session. An oversized
request returns `invalid` and leaves revision unchanged.

`stop` covers the named case through the supplied revision. If disconnect or
timeout leaves `saved` at zero, repeat the stop after reconnecting as
described in [Recover a terminal case](#recover-a-terminal-case).

## Synthetic private registration

In the isolated Linux lab, from the checkout, create and initialize a new
private instance directory:

```sh
(
  set -eu
  mkdir -m 700 pair
  cd pair
  ../broski init
)
```

From the checkout, pair and poll from that directory, replacing `PORT` with
the loopback port:

```sh
(
  set -eu
  cd pair
  ../broski pair --loopback PORT
  ../broski daemon --synthetic-private
)
```

While `pair` waits, send the displayed phrase in the intended private
conversation, then type `share progress` or `share progress and preferences`
in the terminal. The phrase must appear once in the first 100 pending updates,
and pairing does not acknowledge them; a phrase behind an already full batch
cannot be verified. If an attempt failed, rerun the pair-and-poll block first,
then send the newly displayed phrase. From `pair`, restart with current
consent by running `../broski daemon --synthetic-private`; `../broski status`
reports when polling exits or reasoning stops. Missing messages cannot be
recovered by polling; check the original chat. After consent withdrawal use
`../broski daemon --synthetic` from `pair`; pairing by phrase requires a new
instance.

## Reply length

In paired private chat send `Use short replies for this agent.`; the
confirmation states scope. Send `Show a reply.` for draft status or
`Make this reply detailed.` for one reply; every length keeps the review
warning. Send `Why this reply length?` for the current reference. Reverse with
`Undo my short setting. Reference: TOKEN`, or
`Reject inferred short replies. Reference: TOKEN`; substitute `detailed`
for `short` when needed. A stale reference cannot change the new choice.

From the instance directory with the daemon running, replace `REFERENCE`
with the token from `Why this reply length?`:

```sh
printf '%s\n' 'Why this reply length?' | ../broski preference
printf '%s\n' 'Undo my short setting.' | ../broski preference 41 REFERENCE
```

Use a fresh positive event ID per change and retry with the same ID and
text. To correct or withdraw feedback, append the original event ID and last
successful `revision`:

```sh
printf '%s\n' 'I liked the short reply.' | ../broski preference 51
printf '%s\n' 'Withdraw my feedback.' | ../broski preference 52 51 1
```

In private chat, edit the original feedback message to say
`Withdraw my feedback.`; a new message cannot identify the observation. See
[preference rules](../lab/preferences.md) for private chat.

## Follow private work

With synthetic private polling and its daemon running, from the instance
directory replace `REFERENCE` with a reference shown by `follow`:

```sh
../broski follow latest
../broski follow before REFERENCE
../broski follow REFERENCE
```

Use `latest` for the newest shared case, `before REFERENCE` for the preceding
visible case and `REFERENCE` to check the same case again. References work
only in this instance.

A registered sender requests one investigation with `/think TEXT`; ordinary
messages create pending cases, and preference commands use the same receiver
without starting work. A missing receipt leaves delivery `held`; the
terminal can follow but not change a case. For `uncertain`, check the
original conversation before acting; repeating could send the answer twice.

If the receiver is offline the daemon retries up to three times; `follow`
shows `retrying`, then `paused` with delivery `cancelled`. `approval_required`
means a tool proposal stopped the investigation; editing cannot clear it and
the private client cannot approve tools, so send a new `/think` request
needing no action.

Edit the original private message to correct its case; newest edit wins.
Replacement requires both old and new text to start with `/think ` under the
current grant. Removing the prefix retires the investigation; restoring it
requests a new turn. An evidence change interrupts the old turn and may start
one fresh turn; further changes pause it. A held or confirmed reply blocks
another attempt.

## Synthetic Linux lab

Use `broski daemon --synthetic` only in the
[isolated installation](../lab/pair/clients/terminal.blood) with the
[confined helper](../helper/README.md) and loopback fixture. Start and
restart with the same build and mode; never run earlier binaries on upgraded
state. Submit a fresh `--think` correction to authorize another turn; a
duplicate never renews authority. A restart expires waiting corrections.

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
trusted parents, reserved for the terminal. Keep the database, `broski.local`
and `broski.writer` together; never copy an active instance or run another
writer alongside the daemon. Run `init` again only while stopped; it checks
identity and grant but cannot restore revoked access. If interrupted
initialization left no record, use a fresh directory for a new synthetic
test.

Keep SQLite in WAL mode and preserve the database and sidecars together for
offline recovery. Setup and startup refuse databases whose identity they
cannot read. Access requires the same UID; other processes with your UID and
directory access share your authority.
