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

`mise run replay TOKEN` with a failure token reproduces a receipt failure;
keep `drop:` to repeat deletion or remove it for the intact database. Exit
codes: `0` passed, `1` failed, `2` unavailable including invalid tokens.
`mise.toml` and `lab/native/main.blood` list remaining scenarios.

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

To roll back, inspect a compatible version and send `roll back NAME` with
that reference. `disable NAME` keeps the selection; `remove NAME` clears it;
neither clears unresolved transport evidence. To add an extension, review
its self-contained source and register loader, version, SHA-256 and requested
tools in `helper/catalog.ts`, then run `bun build.ts --catalog` in `helper`.
Packaging rejects stale catalogs or changed source bytes; Blood pins the
reviewed entry and terminal grant generation. A different external action
needs its own authority and receiver contract.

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
Track Mac helper isolation in
[#158](https://github.com/altaywtf/broski/issues/158).

If the helper exits or sends malformed output after `ready`, keep the control
pipe open, check `status`/`turn` or request `stop`, and wait for `saved`
before treating admission as durable. A helper exit proves neither remote
cessation nor a receiver outcome. A recovered proposal blocks approval until
reconciliation; keep missing evidence blocked.

## Lab-only interfaces

The trusted launcher and control-pipe modes, such as `--pair`, `--intake`,
`--poll-test`, `--daemon-test`, `--replies-test`, `--pair-replies-test`,
`--restore-test`, `--worker-test` and `--session-test`, are for disposable
labs only. Keep launchers, arguments, pipes, synthetic data and the database
under operator control; never expose pipes as network endpoints, share an
intake pipe between accounts, connect worker output directly to the daemon,
or run these interfaces on live data. Possessing an intake pipe authenticates
its source, and binding names are public. Some fixtures execute an earlier
build with your permissions; trust only such builds.

## Benchmark the installed binary

On a quiet machine, save JSON outside the checkout:

```sh
mise run bench > /tmp/calibration.json
mise run bench ./baseline ./candidate > /tmp/comparison.json
```

`BLOOD_CC` selects Clang and unavailable tool versions appear as `null`.
Comparison exits 1 if the candidate loses at least 11 of 12 pairs in a case
and its median paired wall-time ratio is at least 1.15; hosted CI skips timing
decisions. Use trusted offline builds only. Each launch starts a new session
and process group; helpers must stay there and parents must wait. Linux
requires `/proc/thread-self/children` and child subreaper support; macOS
supports single-process candidates only. Run `verify` and `bench` outside
another `sandbox-exec` invocation (nested launchers can exit 71) and compare
binaries on the same machine with the same launcher.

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

The lab also checks the helper's embedded Bun revision independently of `bun`
on `PATH`; this detects revision mismatches but cannot authenticate the
executable.

On a minimal Ubuntu 24.04 system the daemon needs `libcurl4t64` even for
`doctor`. A daemon built on Ubuntu 26.04 required `GLIBC_2.42` and failed on
24.04 with glibc 2.39. Rebuilding the daemon on 24.04 allowed the same helper
and launcher to start.

The checksums detect incomplete copies. They do not authenticate downloaded
archives. No package is published.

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

## Evidence limits

The lab uses synthetic data, loopback services and disposable roots. It does
not establish general schema migration safety, production cleanup, fresh OS
installation, power loss or package authentication, and it does not test a
live provider. Process exit, receiver records and local idle do not prove
remote cessation. Hosted CI skips timing decisions.
