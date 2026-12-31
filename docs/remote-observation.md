# Native remote observation (isolated)

This is a read-only assistant-side adapter, not a live remote integration.
It does not read or store credentials and is not wired into the plugin yet.

## What exists

`helper/remote.ts` uses the normal `@opencode/client` SDK with an injected
transport. The caller supplies an already-authenticated fetch scoped to one
service; no credential API, environment lookup, registration file or storage
is implemented here. A fixed GET allowlist admits only:

- `/api/info`
- `/api/session/:sessionID`
- `/api/session/:sessionID/inbox`
- `/api/session/:sessionID/message` with fixed `user`/`50`/`desc` queries
- `/api/session/active`
- `/api/experimental/job?sessionID=...`
- `/api/event` with allowed event types

Only explicitly listed session IDs can be addressed. Other origins, write
methods, bodies, other paths and non-allowlisted sessions fail before reaching
the injected transport; redirects are refused by the fetch request.

An observation pins the service origin, `/api/info` hostname/PID/version and
the independent session's creation time, project and directory, plus the
existing grant identity. The returned object has the same fields as the
plugin's existing `ProjectUpdate` (`coverage`, `latest`, `cancel`, `identity`,
`execution`, `action`, `deliveries`). Any failed, unauthorized or changed
source returns `coverage: "unavailable"` and `execution: "unknown"`.

`/api/event` is only a wake hint. `remoteSignal` keeps only the event ID,
type and session ID; `RemoteReconciler` coalesces duplicate hints into one
bounded reconciliation, and `reconnect()` always reconciles current metadata
because events during a gap are not replayed.

## Verified

- `bun test remote.test.ts` in `helper/`: synthetic two-service HTTP fixture
  covering pending inbox, idle with an active shell job, wrong-service
  same-ID copies, remapped identity, HTTP errors/denial, duplicate events and
  reconnects with a missed mutation.
- `bun fixture/remote.ts` in `helper/`: two isolated stock OpenCode 2.7.0
  services with synthetic sessions. It confirms the real API behavior for
  pending inbox, idle execution with a running background shell job,
  `/api/event` hints and gaps, denied authentication and changed service
  identity.

## Smallest missing decision before production wiring

Production needs an owner-approved authenticated transport and binding source:
who supplies the service-scoped authenticated fetch, whether/how its
credential is stored or delegated and revoked, which service/session fields
(`origin`, `hostname`, `pid`, `version`, `created`, `projectID`, `directory`)
are enrolled, and whether a changed process identity or service restart should
hold the grant for owner re-approval. It also needs a decision on using the
experimental background-job endpoint for outstanding-work detection. Until
then the existing local-only plugin path remains unchanged and remote
observation is inert.
