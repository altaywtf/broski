# Offline terminal

Use synthetic data only. The terminal starts without a provider or helper.
Offline chat saves work locally. It never sends a message or runs a model.

Run `broski` in a terminal for usage. Empty stdin exits without creating
state. Nonempty piped input with no arguments selects the legacy lab.

Follow the [lab setup](README.md#run-the-lab). From the checkout:

```sh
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
original revision. `conflict` means an event number was reused with a
different request. `busy` permits a retry. `stale` means you should check
the current revision before submitting a new event.

`correct` takes the expected revision before the new event number.
Only one competing correction can advance that revision. A correction
hides superseded answers. Stop the prior turn explicitly if it is still
running. Each case accepts up to 256 revisions. Use up to 2,048 UTF-8
bytes of text, within a 4,096-byte encoded request. The CLI strips one
final LF. It reads a line interactively or piped input through EOF.

`stop` covers the named case through the supplied revision. The CLI prints
`Stopping. Waiting for storage.` on stderr after admission. It uses fresh
status connections to check for the committed `saved` timestamp. Closing
the client leaves the stop queued. A daemon crash before commit can lose
the admission. After a disconnect or timeout, check `status CASE REV`.
Repeat the stop if `saved` is zero and the daemon has restarted.

Case status reports the committed snapshot age in `age_ms`. A
`waiting_for_storage` state is an in-memory fence. `idle` is 1 when local
turns have cleared, 0 when clearance is pending, and −1 without a helper
turn. A lost helper proves no cessation. `remote` stays `unknown` until
independent confirmation. `receiver: unresolved` survives cancellation.
The terminal cannot supply receiver evidence.

## Synthetic Linux lab

Use `broski daemon --synthetic` only in the [isolated installation](lab/pair/terminal.py)
with the [confined helper](helper/README.md) and loopback fixture.
Restart a paired database in the same mode. Request one synthetic turn
by appending `--think` to `chat` or `correct`:

```sh
echo finish | /broski chat 8 103 --think
/broski status 8 1
```

The receipt, approval, claim and turn commit together. Read `turn` and
`answer` through status. Only a current eligible answer is visible.
`no_helper` leaves no new event. A pending prior turn can block a new
approval. No terminal command can dispatch a proposal or replay an old
approval.

## Keep the instance private

Use a new directory owned by your effective user with mode `0700`.
Keep its parents trusted. Reserve it for the terminal. Keep the database,
`broski.local` identity record and `broski.writer` together. Never copy
an active instance or mix it with the pipe labs.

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

Run `mise run local` from the checkout to exercise the installed commands.
`mise run replay` includes the terminal disconnect and restart model.
Keep the `terminal:` prefix when replaying a failure.
The [foreign peer fixture](lab/local_peer.py) runs only in disposable Linux CI.
