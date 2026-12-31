# Broski lab

For the OpenCode plugin, run the [isolated restart test](opencode.md#verify-locally).
The standalone lab uses synthetic data in a fresh directory for each test.
For an interactive session, follow the [terminal guide](cli.md).

## Run the lab

Install [mise](https://mise.jdx.dev/), `curl`, `unzip`, `ar`, OpenSSL 3+ and
libcurl 7.80+ with HTTPS and development headers. On Apple Silicon use
Homebrew's default prefix and put OpenSSL 3+ on `PATH` for test certificates.
`broski doctor` checks libcurl version, TLS backend and HTTPS support. The lab
targets these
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

Install `tzdata` for named zones. Repeat setup after changing the compiler,
SQLite pin or lockfile.

## Verify the build

Run `mise run verify` offline; `mise.toml` lists the lab commands. On Linux,
`mise run live-cases` exercises installed live cases against a loopback
OpenCode stand-in without login; closing the local connection does not prove
a provider stopped.

`mise run replay TOKEN` with a failure token replays a receipt failure; keep
`drop:` to repeat deletion or remove it for the intact database. Exit codes:
`0` passed, `1` failed, `2` unavailable including invalid tokens.

## Review a bundled extension

In the [isolated Linux lab](../lab/pair/), with a synthetic daemon running
in a private instance directory, use the path to the built binary (for
example `../broski`) and inspect a version before granting access. Replace
`REFERENCE` with the value from inspection and inspect again after a change,
restart or lost reply:

```sh
printf '%s\n' 'inspect checklist 2' | ../broski extension
printf '%s\n' 'enable checklist 2 with checklist and checklist_record' | ../broski extension REFERENCE
```

The response shows requested version and access alongside selected version
and state. Bundled choices are listed in the [catalog](../helper/catalog.ts);
chat cannot install code from a path or URL. `daemon --synthetic` loads the
selection; changing configuration retires that helper and needs a restart,
while private polling runs without terminal extensions.

To roll back, inspect a compatible version and send `roll back NAME` with
that reference. `disable NAME` keeps the selection; `remove NAME` clears it;
neither clears unresolved transport evidence. To add an extension, review
its source and register it in `helper/catalog.ts`, then run
`bun build.ts --catalog` in `helper`; packaging rejects stale catalogs.
A different external action needs its own authority and receiver contract.

## Run the installed pair

On a disposable Ubuntu 24.04 runner, follow the build and archive checks in
[Installed pair](../.github/workflows/pair.yml). After the `pair-controls`
build, run `bash .github/run-suites.sh coordination` and
`bash .github/run-suites.sh conversations` from the checkout. Run
`sudo /tmp/installed-pair complete` separately for the memory measurement.
To reproduce one failure, use the suite name from the log prefix, for
example `sudo /tmp/installed-pair answers`.

Run `sudo /tmp/installed-pair terminal-workload` alone. Its 10,000 CLI
launches must finish before the stalled provider times out. The `clients`
suite covers the other terminal scenarios. The original `terminal` command
still runs both in order.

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
On macOS the installed daemon runs offline; supervised startup and private
registration are unsupported. Track Mac helper isolation in
[#158](https://github.com/altaywtf/broski/issues/158).

If the helper exits or sends malformed output after `ready`, keep the control
pipe open, check `status`/`turn` or request `stop`, and wait for `saved`
before treating admission as durable. A helper exit proves neither remote
cessation nor a receiver outcome. A recovered proposal blocks approval until
reconciliation; keep missing evidence blocked.

## Lab-only interfaces

Trusted launcher and control-pipe modes are for disposable labs only. Keep
launchers, arguments, pipes, synthetic data and the database under operator
control; never expose pipes as network endpoints, share an intake pipe
between accounts, connect worker output directly to the daemon, or run these
interfaces on live data. Possessing an intake pipe authenticates its source,
and binding names are public. Some fixtures execute an earlier build with
your permissions; trust only such builds.

## Benchmark the installed binary

On a quiet machine, save JSON outside the checkout:

```sh
mise run bench > /tmp/calibration.json
mise run bench ./baseline ./candidate > /tmp/comparison.json
```

Hosted CI skips timing decisions. Use trusted offline builds only. Linux
requires `/proc/thread-self/children` and child subreaper support; macOS
supports single-process candidates only. Run `verify` and `bench` outside
another `sandbox-exec` invocation (nested launchers can exit 71) and compare
binaries on the same machine with the same launcher.

## Build the offline Linux archive

On a clean Linux x86-64 checkout with the pinned tools, run `mise run setup`
and `mise run bundle-setup` with network access. Then `mise run bundle`
builds `broski-linux-x86_64.tar` offline. The archive contains the daemon,
launcher, compiled helper, versions, checksums, license and notices; it
excludes credentials, test clients, certificate authorities and instance
data. Build on the oldest target you intend to test. On minimal Ubuntu 24.04
install `libcurl4t64` before running even `doctor`.

`mise run bundle` generates the archive and its `NOTICES`. The [notice
inputs](../lab/package/inputs.blood) and [archive checks](../lab/package/archive.blood)
verify packaged files; companion package [notices](../packaging/NOTICES) and
[digests](../packaging/notices.sha256) are separate. These checks detect
mismatched or incomplete files, not authenticity.

Do not redistribute this lab archive. Redistribution of the embedded Bun
TinyCC source remains unresolved. JavaScriptCore generated tables and WebKit
source inclusion and legal review remain open. The reconstructed Rust build
inputs are unverified candidates, and `@npmcli/agent` 4.0.2 lacks a copyright
notice in its package tree. Keep this archive in the lab. The detailed
source-range provenance previously here is recorded in [da1dd83](https://github.com/altaywtf/broski/blob/da1dd83/docs/lab.md#build-the-offline-linux-archive).

## Evidence limits

The lab uses synthetic data, loopback services and disposable roots. Process
exit, receiver records and local idle do not prove remote cessation. It does
not establish production deployment, migration safety, power loss recovery,
package authenticity or live provider behavior.
