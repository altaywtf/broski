# Offline terminal

Use synthetic data only. The terminal starts without a provider or helper.
It can check the daemon and its access to committed state. Chat and case
controls are outside this offline test.

Run `broski` in a terminal for usage. Empty stdin exits without creating
state. Nonempty piped input with no arguments selects the legacy lab.

Follow the [build instructions](README.md#try-it-offline). From the checkout:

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

- Exit 0: setup succeeded or the daemon verified access.
- Exit 1: the initialized instance has no listening daemon.
- Exit 2: check the reported problem before retrying. A busy writer can
  mean a daemon is already running. A rejected identity can mean you mixed
  files from different instances.

Stop the foreground daemon with Ctrl-C. Restart in the same directory.
The next daemon checks the old socket under the writer lock. It removes
only a stale socket. Leave the lock file in place.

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
instance and current daemon owner before sending its status request.
Processes running as your user with access to this directory share that
trust. Keep the helper outside it.

Run `mise run local` from the checkout to exercise the installed commands.
The [foreign peer fixture](lab/native/local_peer.blood) runs only in disposable Linux CI.
