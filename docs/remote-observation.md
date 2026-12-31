# Remote project status and observation

## Direct assistant status path

The installed plugin offers the adopted assistant a native, read-only
`broski_projects` tool. It refreshes the assistant's existing tracked projects
through their existing native local or registered-service bindings and returns
only permitted project data: project and service identity, state, execution,
background work, outstanding expected result, and latest allowed evidence with
its age.

It distinguishes stopped, idle, waiting (including queued input and meaningful
background work), running, offline, unknown and owner-verified outcomes. A
failed refresh returns the bounded reason without retrying or delegating to a
worker. The tool grants no permissions, wake authority, endpoints, credentials
or access to untracked sessions. Workers and nested descendants are not offered
the tool and are denied if they call it.

## Fixture-only observation boundary

`helper/remote.ts` is a separate read-only SDK adapter for the native HTTP API.
It is not imported by the plugin. It accepts only an injected authenticated
transport, fixed GET endpoints and an explicit session allowlist; it pins the
service and session identity and never reads, stores or returns credentials.

Its event handling is a hint-only boundary: `/api/event` keeps no payload,
duplicate event IDs coalesce and reconnect always reconciles current metadata.
The isolated stock 2.7.0 fixture uses a test-only local permission, durable
SQLite evidence store and fake recipient to queue minimal evidence in a test
assistant's native inbox exactly once, including missed-event reconnect,
duplicate and wrong-service negatives. Those fixture pieces are not a
production notification, credential or enrollment path.

## Narrowest remaining decision

Production remains on-demand status only. Before connecting event-driven remote
observation to an adopted assistant, the owner must decide whether the plugin
may hold a scoped remote event subscription and deliver resulting evidence to
its native inbox, and which existing grant/recipient authority covers that
notification. Until then no background remote listener, synthetic wake or
automatic delivery is enabled.
