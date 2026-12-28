# Retrieve synthetic evidence

Run `mise run retrieval` after setup. The [fixture](native/retrieval.blood) installs
the binary in disposable directories. Use only private lab pipes and
synthetic intake events. Run `broski --retrieve BINDING` in the same
instance directory after provisioning intake. The reader opens an existing
database read-only. SQLite may create WAL sidecars. The trusted launcher chooses
the binding. Anyone with the pipe can read that conversation.

Send one UTF-8 phrase per line, up to 256 bytes before LF. Uppercase
` OR ` separates alternatives. Send an empty line for constraints alone.
For example, `amber OR indigo` requests either word.

The [reader](../retrieval.blood) returns one JSON object per line.
`results` includes the source, account, principal, audience, binding and
original grant generation shared by every item. Each item identifies its
event, case and revision. `received` records local intake time. The trusted
fixture can mark a version `mandatory` and supply `observed` and `expires`
in `provenance` as Unix seconds. Null means unknown. A work deadline has
no bearing on evidence freshness. A new revision replaces the old one
even when the replacement has expired. Set initial policy before exposing
the lab pipe. Replacing mandatory, dated or pending evidence under the
same binding and generation sets `pending=1` at intake. All lookups in
that scope return `unavailable` until the operator sets the replacement's
policy and clears `pending` together. A new generation starts independently.

`constraints` contains every eligible mandatory item, including on a miss.
`matches` contains up to five other items in ascending BM25 score and
case ID order. Unknown freshness stays visible for inspection. Never use
a hit to authorize work. The daemon still checks stops, approvals and
unresolved effects. A response over 65,536 bytes fails as `unavailable`;
discard the whole answer and retry after repairing the cause.

The reader pins one grant generation. `denied` requires a fresh authorized
pipe. Re-enabling a grant leaves earlier evidence inaccessible. Older
databases lack original grants for past deliveries. Only new intake can
supply that provenance. Timer rows never enter the corpus.

The reader checks at most 10,001 eligible metadata rows before copying
any bodies in the same snapshot. More than 10,000 rows or 8 MiB of UTF-8
text returns `unavailable`. An empty query counts mandatory evidence alone.
These limits bound input to the index. SQLite also needs memory for
metadata, postings and intermediate results. History scans can still grow.

Each nonempty lookup rebuilds a private in-memory index. The reader compares all
eligible versions again after assembling the response. A concurrent
change can return `unavailable`. The last check precedes the pipe write.
For [active sessions](https://github.com/altaywtf/broski/issues/22),
revalidate the returned scope, generation, revisions and expiry before
reuse or dispatch. This lab has no model or prompt cache.

The fixture prints seven warm pipe round trips at each corpus size,
including rebuild, authorization, ranking, recheck and JSON decoding.
Growth measures SQLite main database pages since provisioning. Bulk
rows include deliveries and provenance only. Temporary memory and WAL
bytes are outside that measurement. The lexical baseline misses
`recurring gathering` for `weekly meeting` and `minutes` for `notes`.
Four competing matches put the target `notes` fifth. The fixture reports
first-place hits separately from hits anywhere in the first five.
The shared-corpus control must reverse the first two visible hits.

Run `mise run replay` for generated corrections, expiry, grant restoration
and restart on a pinned pipe. Only restart kills and replaces the reader.
Keep the `retrieval:` prefix when replaying a token. The
negative control rewrites old provenance to the restored generation.
