# Reading project status

Check the evidence age before acting. [Ask for a fresh check](opencode.md#check-status-directly)
if it predates the change you care about.

## Direct assistant status path

Only the adopted assistant can call `broski_projects`. It checks all tracked
projects by default. `conversations` selects one to ten exact links, session
IDs or unambiguous names. The ten most urgent get full details; `others`
counts the rest by status. Checks read history for steering and cancellation
without returning message bodies, waking leads, delegating or changing permissions.

Each row shows the [conversation name](opencode.md#adopt-and-follow), linked
only after identity verification, lead activity, jobs, expected result and
latest evidence with its age.

| Status | What it means |
| --- | --- |
| `verified` | The owner verified the outcome. |
| `stopped` | The assignment was cancelled. Work may still be running. |
| `offline` | The service is unavailable. |
| `moved` | The conversation changed projects or directories. Confirm its new location before tracking it again. |
| `waiting` | Check for queued or pending inbox input, review or background jobs. |
| `running` | The lead or a direct child is active. |
| `idle` | The lead is idle. Check the result before marking it complete. |
| `unknown` | The available evidence cannot establish the state, for example when a conversation was already archived at its first check. |

Once Broski confirms an archive against a previously verified assignment,
the conversation leaves the active list. Its history stays in `broski brief`.

For `waiting`, check `state` and `reason`:

- `pending`: Resolve queued or pending inbox input or wait for background
  jobs to finish and their results to be collected. Outstanding jobs set
  `background` to true, even with an idle lead.
- `review`: You wrote directly to the lead. The hold clears on the next
  check after a completed text reply. Failed or interrupted turns don't
  count. The task, receipts and any used handoff stay unchanged.
- Older worktree confirmation holds can also show `waiting`.

`handoff_state` survives loss of contact and is separate from activity.
It starts at `null`. An external pause shows `paused`. `reserved` means
attempted and doesn't prove the message arrived. `accepted` means admitted,
`queued` means waiting in the queue
and `observed` means seen in history. None proves success. Only
[owner verification](opencode.md#check-status-directly) sets `verified_outcome`.

Only workers whose native parent is the project session count toward its
active and total workers. `worker_state` is `active` if any are running,
`inactive` if none are running but some exist, or `never` if none were found.
If either count is `unknown`, `worker_state` is also `unknown`. The other
count stays visible when available.

### Incomplete checks

After 16 seconds of checks, `fresh: false` means unfinished rows use saved
data. The next check favors the least recently checked. At 20 seconds the
tool itself times out. If a project or the list changes, Broski rereads
the list and retries at most twice within the deadline, reusing valid results.

Retry a busy store or changed project or list. For an unreadable store,
check ownership and run `broski setup`. Invalid data gets a separate error.
Older CLIs without a reason may report only a generic failure.

## External projects over HTTPS

The plugin watches the fnox config for changes. Missing profiles, failed authentication,
untrusted certificates and unreachable services block access without
exposing credentials.

Keep clocks synchronized and preserve the origin's HTTP `Date` through
proxies. Broski compares remote messages with local enrollment and receipt
times using authenticated responses. It allows for second precision, one
second of server caching and request latency. Missing, aged or conflicting
dates, or an estimated offset range entirely outside ±5 seconds, block the
check.

If Broski cannot tell whether user input came before enrollment, it holds
the assignment and blocks handoff. Check the original conversation and
clock settings before changing the assignment. A clock adjustment since
enrollment or a proxy rewriting dates can still cause incorrect ordering.

## Enrollment and limits

See [session eligibility and privacy](opencode.md#adopt-and-follow) and
[external access, restarts and worktree moves](opencode.md#follow-work-on-another-service).
