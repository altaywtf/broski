# Reading project status

In the [source build](opencode.md#build-the-local-package), ordinary turns
use the last saved observations for external projects. Check the evidence
age. For a fresh check, ask the adopted assistant to use `broski_projects`.

## Direct assistant status path

Without arguments, `broski_projects` checks every enrolled project. With
`conversations`, a list of up to ten links, it checks only those. In a longer
list, the ten most urgent get full details and `others` counts the rest by
status. If time runs out, the answer says `fresh: false`, the remaining rows
come from the last check and the next check starts with them. It works
without waking sessions, delegating work or changing permissions. Workers
and their descendants cannot call it. The plugin reads history for steering
and cancellation but leaves message bodies out of the result.

Each result identifies the conversation by its name and link instead of a
project number, owner label or service label. It shows lead activity,
background work, the expected result and the latest evidence with its age.
Links contain only the session ID, creation time and a host tag. A link is
shown only when the pinned identity has been verified; otherwise the escaped
conversation name stands alone.
If the tracked project list or a project changes during a check, Broski
re-reads the list and retries at most twice within the tool's deadline. It
reuses observations that are still valid and reads only what changed. Ordinary
turns still use saved observations and read no remote services. A failed check
returns a plain reason: another Broski process is using the store, the project
list changed, a project changed during the check, the store cannot be opened
or read, or the data is invalid. Older Broski versions without a machine
reason fall back to a generic message.

`handoff_state` records the last durable handoff evidence independently of
activity and service availability. It is `null` before a handoff, `paused`
for a paused external assignment, or `reserved`, `accepted`, `queued` or
`observed`. A reservation alone does not prove the message arrived.

| Status | What it means |
| --- | --- |
| `verified` | The owner verified the outcome. |
| `stopped` | The assignment was cancelled. Work may still be running. |
| `offline` | The service is unavailable. |
| `waiting` | Check for queued or pending inbox input, review or background jobs. |
| `running` | The lead or a direct child is active. |
| `idle` | The lead is idle. Check the result before marking it complete. |
| `unknown` | The available evidence cannot establish the state, including an archived session, clone or unverified worktree move. |

Queued or pending inbox entries and running or unconsumed background jobs put
the project on `pending` coverage and show `waiting`, even when the lead is
idle. `background` is true when jobs are outstanding; `state` stays `pending`
for either inbox input or jobs. Check `reason` for the cause.
Resolve the input or wait for jobs to finish
before expecting `idle`.

Only workers whose native parent is the project session count toward its
active and total workers. `worker_state` is `active` if any are running,
`inactive` if none are running but some exist, or `never` if none were found.
If either count is `unknown`, `worker_state` is also `unknown`. The other
count stays visible when available.

## External projects over HTTPS

Each [enrolled service](opencode.md#follow-work-on-another-service) shares
one authenticated `@opencode/client` for reads, events and
[authorized handoffs](opencode.md#one-remote-handoff). The plugin watches
the fnox config for changes. Missing profiles, failed authentication,
untrusted certificates and unreachable services block access without
exposing credentials.

Keep clocks synchronized and preserve the origin's HTTP `Date` through
proxies. Broski compares remote messages with local enrollment and receipt
times using authenticated responses. It allows for second precision, one
second of server caching and request latency. Missing, aged or conflicting
dates, or an estimated offset range entirely outside ±5 seconds, block the
check.

Renaming a session changes the name shown after the next check. The link
still opens the same conversation.

If Broski cannot tell whether user input came before enrollment, it holds
the assignment and blocks handoff. Check the original conversation and
clock settings before changing the assignment. A clock adjustment since
enrollment or a proxy rewriting dates can still cause incorrect ordering.

## Enrollment and limits

The operator [chooses the sessions](opencode.md#adopt-and-follow) and
[configures external access](opencode.md#follow-work-on-another-service).
Tracking starts no work. A service restart preserves the grant
only if the origin, host and session identity still match.
