# Session helper

Build on Linux with Bun 1.5.0 from this directory:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check
bun run build
sudo unshare -mn python3 -u test.py
```

Only `broski-helper` goes in the installation. The test copies it and its system
libraries into a fresh root, mounts procfs and runs as an unprivileged user.
Startup includes creating or reopening a session. The memory sample sums RSS
across the process tree until the first reply, so shared pages can count twice.

## Daemon contract

Start `broski-helper /absolute/private/state instance` with an empty environment,
anonymous pipes for stdin and stdout, and no other inherited descriptors except
stderr. Keep networking disabled. Supply an owned mode `0700` directory with a
canonical path and trusted parents. Reserve it for one instance and one process
at a time. Reserve `instance.pending` for interrupted initialization. Keep the
daemon database elsewhere. Never pass credentials.

Send one UTF-8 JSON object per LF, at most 4096 bytes before LF. Wait for a
reply before the next request. A protocol or startup error closes the pipes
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

## SDK upgrade checks

- [SDK 2.6.7](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/sdk/src/internal/host.ts)
  defaults to an in-memory database. Keep the explicit path. The
  [Effect entry point](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/sdk/src/effect/opencode.ts)
  exposes direct session operations. Avoid its deprecated runtime overrides.
- [Server options](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/server/src/options.ts)
  expose project and Claude discovery switches. The
  [core discovery code](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/config/discovery.ts)
  also reads system configuration. Refuse `/etc/opencode` before import.
  Use a fresh private home per launch and verify the SDK's config sources.
- The [core package](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/package.json)
  maps three optional runtime imports to disabled implementations for workerd.
  The build selects those implementations for Claude Agent and PTYs only.
  Recheck the mappings and marker controls on every upgrade.
