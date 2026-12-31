# Remote project status and observation

## Direct assistant status path

The installed plugin offers the adopted assistant a native, read-only
`broski_projects` tool. It refreshes each permitted tracked project through its
existing native local or external binding and returns only allowed project
data: project and owner identity, service, lead activity, active and total direct
child worker counts when native metadata can attribute them, meaningful
background work, outstanding expected result, and latest allowed evidence with
its age. Child attribution uses the exact native parent session, so another
root's workers in the same workspace are not counted; no prompt text,
conversation bodies or new tracking store are read. `worker_state` is `active`
when a direct child is running, `inactive` when children exist but none are
running, `never` when none were attributed, and `unknown` when native child
metadata is unavailable or incomplete; counts are then `unknown`, not `0`.

It distinguishes stopped, idle, waiting (including queued input and meaningful
background work), running (including active children), offline, unknown and
owner-verified outcomes. A failed refresh returns the bounded reason without
retrying or delegating to a worker. The tool adds no grants, permissions,
endpoints, credentials, wake authority or access to untracked sessions. Workers
and nested descendants are not offered the tool and are denied if they call it.

## External projects over HTTPS

Existing local loopback projects keep using their native loopback registration.
For another host, the trusted operator enrolls a fixed HTTPS origin and a
non-secret fnox profile name; the origin must be an exact `https://` origin
without path, query or credentials. The profile lives in
`$HOME/.config/fnox/config.toml`, scopes `OPENCODE_PASSWORD` to that profile and
is resolved only for the native OpenCode CLI under the plugin service account.

```sh
broski track PROJECT_SESSION TASK HTTPS_ORIGIN HOST CREATED_MS DIRECTORY LABEL PROFILE
```

The plugin calls `fnox -c "$HOME/.config/fnox/config.toml" -P PROFILE
--no-defaults exec -- opencode api --server HTTPS_ORIGIN GET /api/...` only for
fixed read-only routes derived from the existing grant. It does not accept an
endpoint or route from model input, does not store credentials, does not copy
credentials into `service.json`, and relies on the native client for
authentication and TLS verification. The profile is resolved on each refresh,
so an already-running OpenCode service consumes credential updates without
restart; its environment needs `fnox` and `opencode` on `PATH` and the same
`$HOME`. A missing profile, rejected authentication, untrusted TLS certificate
or unreachable service fails closed with a bounded reason and no secret.

After an explicit one-off owner confirmation in the adopted conversation, the
same fnox profile supplies the credential to the bundled native
`@opencode/client` helper for one fixed handoff write. The helper removes
ambient credentials, requires the exact HTTPS origin, `POST
/api/session/<id>/synthetic` and fixed handoff body, and uses `redirect:
"error"`, so redirects fail closed without following or resending. Observation
profiles, grants and synthetic signals never authorize an HTTPS write.

## Enrollment and limits

The trusted operator enrolls an additional local root on the adopted assistant
service with:

```sh
broski track SESSION TASK
```

`SESSION` is the root session ID (not a fork or subagent) and `TASK` is its
short description. For another host, use the fixed HTTPS origin and fnox
profile form above with the owner's `/api/info` hostname and session
`time.created` and `location.directory`. Run enrollment as the assistant
service account. Enrollment records observation only; it does not wake the
root, change its assignment, create a worker or grant model write authority.

Observation is read-only and on demand. `broski_projects` takes no arguments;
it refreshes only existing permitted grants and exposes bounded identity,
activity, worker counts, evidence age and failure reason. Event subscriptions,
automatic background listeners, synthetic wakes and automatic notification
delivery are not enabled. Credential provisioning, encrypted references and
owner `/api/info` checks remain operator work; no new proxies, public servers or
credential stores are added.
