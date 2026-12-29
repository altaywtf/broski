# Private reply preferences

Run `mise run preferences` after setup. The [offline fixture](native/memory/preferences.blood)
installs two independent agents and opens two private clients for one owner.
The [Blood service](../src/memory/preferences.blood) handles one preference: reply
length. It renders a synthetic draft status. Required review text stays
visible at every length. The standalone pipe runs without inference or dispatch.

The [paired fixture](pair/clients/follow.blood) uses the same rules after explicit
permission to share preferences. It checks a private `/think draft status`
answer and a terminal backup report before and after undo. The
[renderer](../src/conversation/render.blood) selects the length at delivery or display.
The synthetic provider marks structured answers with `broski.reply.v1:`
and supplies a summary, context, detail and required text. Every length
includes the summary and required text. Standard adds context. Detailed
adds both context and detail. Plain answers and unrecognized formats pass
through unchanged. The private chat can also request `Show a reply.`
without inference. See [terminal commands](../docs/cli.md#reply-length).

## Conversation

Use `broski --preferences BINDING` only with a trusted synthetic launcher.
The pipe belongs to one authorized private client. The launcher authenticates
the owner, distinguishes original feedback from quotes and assistant output,
and supplies stable original event and case identifiers. Never forward a
user-supplied envelope or treat a binding name as authentication.

Send one UTF-8 JSON object per line, up to 4,096 bytes before LF:

```json
{"id":1,"case_id":1,"expected":0,"origin":"owner","original":"desk","reference":"","text":"Use short replies for this agent."}
{"id":0,"case_id":0,"expected":0,"origin":"owner","original":"desk","reference":"","text":"Why this reply length?"}
{"id":2,"case_id":2,"expected":0,"origin":"owner","original":"desk","reference":"<observed reference>","text":"Undo my short setting."}
```

The fixture uses exact phrases. See `preference_intent` for the grammar.
Use zero IDs for inspection and single-reply overrides. They write no
preference. An ambiguous request asks about scope. For a durable change,
use positive IDs. Give each independent conversation item its own case.
For a correction, keep its case, use a fresh event and supply the previous
revision in `expected`. After a lost reply, reopen the pipe and resend the
same event, including its original `reference`. `duplicate` reports the
original revision and current behavior.

`original` is the authenticated binding where the event originated. The
launcher preserves it across relays. The service ignores events arriving
on another binding, even before the original arrives. Independent clients
can use equal numeric IDs. Feedback can correct or withdraw feedback.
Only another explicit setting can correct an active setting. Undo and
rejection are separate events.

The latest active explicit choice wins. Undo names its length and removes
that choice. Setting another length in a new case leaves the previous choice
available for undo. Correcting the original case supersedes that revision.
Two current, independent owner reports with the same feedback can select a
length. Conflicting feedback asks for a choice. Reject an inference with
`Reject inferred short replies.` or its detailed equivalent. This blocks
future inference of that length for this owner, including corrected and
replayed evidence. An explicit choice still works.

For undo and rejection, send the opaque `reference` from the observed
choice. Keep it empty for other requests. A different setting or a change
to the supporting revisions makes the request `stale`, even if the length
is unchanged. Ask again before applying the action to the new choice.

## Storage and trust

The launcher provisions `preference_clients` in SQLite for each approved
owner-only binding and grant generation. Provisioning is outside the
conversation. Rotate the underlying grant to revoke a client. A restored
grant needs fresh registration and a new pipe. The service rechecks
the generation, principal, audience and latest revision on each request.

`preference_events` holds normalized actions and original scope in the
instance database. It never stores message bodies. Only the source client
receives up to two of its own supporting revisions. Another authorized client of the same
principal gets the effective choice and reason. Undo and rejection records
remain effective after a source disappears. They cannot authorize behavior.
The preference journal is separate from work intake and the search index.

On first open, the pipe upgrades journals that predate choice references
in one transaction. It keeps event IDs, revisions, undo targets, rejections
and client grants. Each old event gets a unique token. Its `observed` field
stays empty because the old client supplied no reference. Ask `Why this
reply length?` before undoing or rejecting a choice after upgrade.

The [Tear model](replay/preferences.tear.ts) reopens the executable between
actions and observations. Its control deletes a committed rejection.
Run `mise run replay` to check the model. Keep the `preferences:` prefix on
the printed token when repeating a failure with `mise run replay TOKEN`.

## Installed clients

Run `mise run poll` for [paired client checks](native/telegram/clients.blood).
The poller records the preference and confirmation in the same transaction.
The terminal and the private sender need separate, current grants.
Sharing progress alone does not authorize preference changes. The
[Linux fixture](pair/clients/follow.blood) checks the installed helper and receiver.
