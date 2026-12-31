# Remote project status and observation

## Direct assistant status path

The installed plugin offers the adopted assistant a native, read-only
`broski_projects` tool. It refreshes each permitted tracked project through its
existing native local or external binding and returns only allowed project
data: project and owner identity, service, lead activity, active and total direct
child worker counts when native metadata can attribute them, meaningful
background work, outstanding expected result, and latest allowed evidence with
its age. Child attribution uses the exact native parent session, so another
root's workers in the same workspace are not counted. The plugin reads message
history to detect steering and cancellation. The tool omits message bodies
from its result. `worker_state` is `active`
when a direct child is running, `inactive` when children exist but none are
running, `never` when none were attributed, and `unknown` when native child
metadata is unavailable or incomplete; counts are then `unknown`, not `0`.

It distinguishes stopped, idle, waiting (including queued input and meaningful
background work), running (including active children), offline, unknown and
owner-verified outcomes. If background evidence changes during a status check,
the tool can refresh the same grants once more within its deadline. Failures
return a bounded reason without delegating. The tool adds no grants, permissions,
endpoints, credentials, wake authority or access to untracked sessions. Workers
and nested descendants are not offered the tool and are denied if they call it.

## External projects over HTTPS

Existing local loopback projects keep using their native loopback registration.
For another host, the trusted operator enrolls a fixed HTTPS origin and a
non-secret fnox profile name; the origin must be an exact `https://` origin
without path, query or credentials. The profile lives in
`$HOME/.config/fnox/config.toml`, scopes `OPENCODE_PASSWORD` to that profile and
is resolved under the plugin service account.

```sh
broski track PROJECT_SESSION TASK HTTPS_ORIGIN HOST CREATED_MS DIRECTORY LABEL PROFILE
```

One authenticated `@opencode/client` per service handles reads, events and
[authorized handoffs](opencode.md#one-remote-handoff). The plugin reads the
profile through `fnox` when connecting, watches its config for changes and
refuses redirects. A missing profile, rejected authentication, untrusted TLS certificate
or unreachable service fails closed with a bounded reason and no secret.

Keep the service and any HTTPS proxy clocks synchronized. Broski uses the
HTTP `Date` on authenticated reads to compare remote messages with local
enrollment and receipt times. Preserve the origin's `Date` through proxies.
Each check allows for second precision, one second of server caching and
request latency. Missing, aged or conflicting dates, or a measured offset
range entirely outside ±5 seconds, block the check. If the order of user
input is unclear, Broski holds the assignment and blocks handoff. Check
the original conversation and clock settings before changing the assignment.
This assumes a stable clock offset. Clock adjustments since enrollment or
a proxy rewriting dates can still misdate messages. HTTPS tracking pins
the origin, host and session identity across service process restarts.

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

Observation is read-only. `broski_projects` takes no arguments;
it refreshes only existing permitted grants and exposes bounded identity,
activity, worker counts, evidence age and failure reason. A shared event
subscription reconciles tracked activity and reconnect gaps without waking
sessions. Ordinary turns read saved external observations. Credential provisioning, encrypted references and
owner `/api/info` checks remain operator work; no new proxies, public servers or
credential stores are added.
