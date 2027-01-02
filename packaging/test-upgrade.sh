#!/usr/bin/env bash
# Compare the shipped companion and its replacement in the same disposable home.
set -euo pipefail
test "$#" = 2
work=$(mktemp -d)
work=$(cd "$work" && pwd -P)
trap 'rm -rf "$work"' EXIT
mkdir "$work"/{home,old,new}
tar -xzf "$1" -C "$work/old"
tar -xzf "$2" -C "$work/new"
bun=$(mise which bun)
export HOME="$work/home" TMPDIR="$work" XDG_DATA_HOME="$work/home/data" XDG_CONFIG_HOME="$work/home/config"
db=$XDG_DATA_HOME/broski/broski.db
loader=$XDG_CONFIG_HOME/opencode/plugins/broski/index.js
cli() { env -i HOME="$HOME" TMPDIR="$work" XDG_DATA_HOME="$XDG_DATA_HOME" XDG_CONFIG_HOME="$XDG_CONFIG_HOME" "$work/$version/bin/broski" "$@"; }
install_pair() {
  version=$1
  cli setup
  test "$(stat -f %Lp "$loader")" = 600
  test "$(stat -f %Lp "$(dirname "$loader")")" = 700
  test "$(stat -f %Lp "$db")" = 600
  grep -Fq "\"$work/$version/bin/broski\"" "$loader"
  grep -Fq "\"$work/$version/share/broski/server.js\"" "$loader"
  env -i HOME="$HOME" TMPDIR="$work" "$bun" -e '
    const plugin = (await import(process.argv[1])).default
    if (plugin.id !== "broski" || typeof plugin.setup !== "function") throw Error("Invalid loader")
  ' "$loader"
}
snapshot() {
  sqlite3 -readonly "$db" <<'SQL'
SELECT * FROM companion;
SELECT * FROM receipt;
SELECT * FROM work;
SELECT revision,slot,source,task,since,checked,coverage,latest,cancelled,generation FROM projects ORDER BY revision;
SQL
  if test "$full" = yes; then
    sqlite3 -readonly "$db" <<'SQL'
SELECT * FROM coordinator;
SELECT * FROM model_routes ORDER BY role;
SELECT owner FROM projects ORDER BY revision;
SELECT * FROM project_status ORDER BY revision;
SELECT * FROM project_notices ORDER BY revision,kind,topic;
SELECT * FROM admissions ORDER BY revision,kind,topic;
SELECT * FROM remote_handoffs ORDER BY revision;
SQL
  fi
}
models() {
  cli coordinator ses_home on
  cli model ses_home worker fixture/worker#high
  cli model ses_home coordinator fixture/lead
}
refuse() {
  local status=0
  cli "$@" >/dev/null || status=$?
  test "$status" = 2
}
seed_remote() {
  local source payload
  for source in ses_allowed ses_sent ses_received; do
    cli track "$source" "Task for $source" https://fixture.invalid fixture 1 /project remote fixture
  done
  cli --sync ses_home >/dev/null <<'JSON'
[
 {"source":"ses_allowed","revision":6,"generation":0,"identity":"fixture_allowed","coverage":"current","latest":"","cancel":""},
 {"source":"ses_sent","revision":7,"generation":0,"identity":"fixture_sent","coverage":"current","latest":"","cancel":""},
 {"source":"ses_received","revision":8,"generation":0,"identity":"fixture_received","coverage":"current","latest":"","cancel":""}
]
JSON
  # Detect the incumbent protocol before candidate setup adds paused_handoffs.
  pauses=$(sqlite3 -readonly "$db" "SELECT count(*) FROM sqlite_schema WHERE name='paused_handoffs'")
  cli handoff-remote ses_allowed on
  for source in ses_sent ses_received; do
    cli handoff-remote "$source" on
    sqlite3 -readonly "$db" "SELECT json_object('revision',revision,'message','msg_'||source)
      FROM projects WHERE source='$source'" > "$work/$source.minimal"
    sqlite3 -readonly "$db" "SELECT json_object('home','ses_home','revision',revision,'message','msg_'||source,
      'owner',owner,'identity',identity,'assignment',task)
      FROM projects JOIN project_status USING(revision) WHERE source='$source'" > "$work/$source.bound"
    payload=minimal
    if test "$pauses" = 1; then payload=bound; fi
    cli --handoff-remote "$source" < "$work/$source.$payload"
  done
  cli --admitted ses_received <<< '{"revision":8,"kind":"handoff","topic":"general","message":"msg_ses_received","receipt":"msg_remote_receipt"}'
  test "$(sqlite3 -readonly "$db" "SELECT count(*) FROM remote_handoffs
    WHERE state='attempted' AND attempted>0 AND message='msg_'||source")" = 2
}
check_remote() {
  local source payload=bound
  if test "$version" = new; then
    # A pre-upgrade plugin may still be running against the replacement CLI.
    refuse --handoff-remote ses_allowed <<< '{"revision":6,"message":"msg_legacy"}'
  elif test "$pauses" = 0; then
    payload=minimal
  fi
  for source in ses_sent ses_received; do
    refuse handoff-remote "$source" on
    refuse --handoff-remote "$source" < "$work/$source.$payload"
  done
  cli --sources ses_home > "$work/remote-sources"
  env -i HOME="$HOME" TMPDIR="$work" "$bun" -e '
    const sources = await Bun.file(process.argv[1]).json()
    for (const [name, revision, state, attempt, receipt] of [
      ["allowed", 6, "authorized", null, null],
      ["sent", 7, "attempted", "msg_ses_sent", null],
      ["received", 8, "attempted", null, "msg_remote_receipt"]
    ]) {
      const row = sources.find(s => s.source === "ses_" + name)
      if (row?.revision !== revision || row.identity !== "fixture_" + name ||
          row.remote_handoff !== state || row.attempt !== attempt ||
          row.receipts.length !== (receipt ? 1 : 0) ||
          (receipt && (row.receipts[0].kind !== "handoff" || row.receipts[0].id !== receipt)))
        throw Error("Unexpected remote handoff for " + name)
    }
  ' "$work/remote-sources"
}
install_pair old
sqlite3 "$db" <<'SQL'
BEGIN IMMEDIATE;
UPDATE receipt SET id=7 WHERE slot=1;
UPDATE work SET id=7,phase=2,revoked=1 WHERE slot=1;
COMMIT;
SQL
cli adopt ses_home
cli track ses_active "Check the build"
cli track ses_held "Hold for review"
cli track ses_done "Cancelled task"
cli track ses_pending "Queued input"
cli track ses_missing "Offline"
# v0.1.0 predates coordinator mode. A failed CLI read must not skip its checks.
tables=$(sqlite3 -readonly "$db" "SELECT count(*) FROM sqlite_schema WHERE name IN ('coordinator','model_routes')")
case "$tables" in
  0) full=no ;;
  2) full=yes ;;
  *) echo "Incomplete coordinator schema" >&2; exit 1 ;;
esac
if test "$full" = yes; then
  cli --coordinator ses_home >/dev/null
  models
fi
cli --refresh ses_home >/dev/null <<'JSON'
[
 {"source":"ses_active","revision":1,"generation":0,"coverage":"current","latest":"","cancel":""},
 {"source":"ses_held","revision":2,"generation":0,"coverage":"current","latest":"msg_review","cancel":""},
 {"source":"ses_done","revision":3,"generation":0,"coverage":"current","latest":"msg_stop","cancel":"msg_stop"},
 {"source":"ses_pending","revision":4,"generation":0,"coverage":"pending","latest":"","cancel":""},
 {"source":"ses_missing","revision":5,"generation":0,"coverage":"unavailable","latest":"","cancel":""}
]
JSON
if test "$full" = yes; then
  cli --notice ses_active <<< '{"revision":1,"kind":"handoff","topic":"general","message":"msg_report"}'
  cli --admitted ses_active <<< '{"revision":1,"kind":"handoff","topic":"general","message":"msg_report","receipt":"msg_received"}'
  sqlite3 "$db" "UPDATE project_status SET identity=json_array('local','fixture',1,'proj_fixture','/project') WHERE revision=2"
  seed_remote
fi
snapshot > "$work/before"
for pair in new old; do
  install_pair "$pair"
  snapshot > "$work/after"
  diff -u "$work/before" "$work/after"
  cli brief > "$work/brief"
  for state in active review cancelled pending unavailable; do
    grep -Fq "\"state\":\"$state\"" "$work/brief"
  done
  cli --sources ses_home > "$work/sources"
  grep -q ses_held "$work/sources"
  if test "$full" = yes; then
    check_remote
    snapshot > "$work/after"
    diff -u "$work/before" "$work/after"
  fi
  if test "$pair" = new && test "$full" = no; then models; fi
  sqlite3 -readonly "$db" 'SELECT role,model FROM model_routes ORDER BY role' > "$work/routes"
  printf '%s\n' 'coordinator|fixture/lead' 'worker|fixture/worker#high' | diff -u - "$work/routes"
  test "$(sqlite3 -readonly "$db" 'PRAGMA integrity_check')" = ok
  test -z "$(sqlite3 -readonly "$db" 'PRAGMA foreign_key_check')"
done
(
  export XDG_DATA_HOME="$HOME/fresh"
  db=$XDG_DATA_HOME/broski/broski.db
  install_pair new
  cli adopt ses_fresh
  cli track ses_first "Before rollback"
  title_update=$(sqlite3 -readonly "$db" "SELECT json_object('source',source,'revision',revision,'generation',generation,'coverage','current','title','Saved across rollback') FROM projects WHERE source='ses_first'")
  cli --refresh ses_fresh >/dev/null <<< "[$title_update]"
  test "$(sqlite3 -readonly "$db" "SELECT title FROM projects WHERE source='ses_first'")" = "Saved across rollback"
  cli track ses_remote "Remote assignment" https://fixture.invalid fixture 1 /project remote fixture
  cli handoff-remote ses_remote off
  install_pair old
  cli track ses_second "During rollback"
  test "$(sqlite3 -readonly "$db" "SELECT title FROM projects WHERE source='ses_first'")" = "Saved across rollback"
  cli brief > "$work/rollback-brief"
  grep -Fq '"state":"active"' "$work/rollback-brief"
  cli --sources ses_fresh > "$work/rollback-sources"
  grep -q ses_first "$work/rollback-sources"
  install_pair new
  test "$(sqlite3 -readonly "$db" "SELECT title FROM projects WHERE source='ses_first'")" = "Saved across rollback"
  cli --sources ses_fresh > "$work/fresh-sources"
  grep -q ses_first "$work/fresh-sources"
  grep -q ses_second "$work/fresh-sources"
  grep -Fq '"title":"Saved across rollback"' "$work/fresh-sources"
  grep -Fq '"remote_handoff":"paused"' "$work/fresh-sources"
  cli --sync ses_fresh >/dev/null <<'JSON'
[{"source":"ses_remote","revision":2,"generation":0,"identity":"fixture","coverage":"current","latest":"","cancel":""}]
JSON
  attempt=$(sqlite3 -readonly "$db" "SELECT json_object('home','ses_fresh','revision',revision,'identity','fixture','owner',owner,'assignment',task,'message','msg_send') FROM projects WHERE source='ses_remote'")
  refuse --handoff-remote ses_remote <<< "$attempt"
  cli handoff-remote ses_remote on
  cli handoff-remote ses_remote off
  refuse --handoff-remote ses_remote <<< "$attempt"
  cli handoff-remote ses_remote on
  refuse --handoff-remote ses_remote <<< '{"revision":2,"message":"msg_legacy"}'
  refuse --handoff-remote ses_remote <<< "${attempt/Remote assignment/Stale assignment}"
  refuse --handoff-remote ses_remote <<< "${attempt/ses_fresh/ses_stale}"
  cli --handoff-remote ses_remote <<< "$attempt" > "$work/reserved"
  grep -Fq '"assignment":"Remote assignment"' "$work/reserved"
  refuse --handoff-remote ses_remote <<< "$attempt"
  # A rollback must not put a retired assignment back in the previous plugin's sources.
  cli --sync ses_fresh >/dev/null <<'JSON'
[{"source":"ses_first","revision":1,"generation":1,"identity":"fixture","coverage":"current","latest":"msg_review"}]
JSON
  cli --sync ses_fresh >/dev/null <<'JSON'
[{"source":"ses_first","revision":1,"generation":2,"identity":"fixture","coverage":"archived"}]
JSON
  cli coordinator ses_fresh on
  cli --sync ses_fresh >/dev/null <<'JSON'
[{"source":"ses_second","revision":3,"generation":0,"identity":"fixture","coverage":"current","execution":"idle","active_children":0,"total_children":0}]
JSON
  step='{"source":"ses_second","revision":3,"generation":1,"identity":"fixture","step":"Run tests","anchor":"msg_ready","key":"verify","request":"msg_owner","advance":false}'
  cli --ready ses_fresh <<< "$step" >/dev/null
  cli coordinator ses_fresh off
  for pair in old new; do
    install_pair "$pair"
    cli --sources ses_fresh | jq -e 'any(.[]; .source=="ses_second") and all(.[]; .source!="ses_first")' >/dev/null
    if test "$pair" = new || test "$full" = yes; then
      test "$(cli --route ses_first)" = null
      cli --coordinator | jq -e 'all(.projects[]; .source!="ses_first")' >/dev/null
    fi
  done
  cli coordinator ses_fresh on
  refuse --claim-ready ses_fresh <<< "$step"
  refuse --ready ses_fresh <<< "$step"
  cli --sources ses_fresh | jq -e 'all(.[]; .ready==null)' >/dev/null
  cli brief | tail -n +2 | jq -e 'any(.responsibilities[];
    .session=="ses_first" and .task=="Before rollback" and .state=="archived" and .evidence=="msg_review")' >/dev/null
  test "$(sqlite3 -readonly "$db" "SELECT count(*) FROM remote_handoffs WHERE state='attempted'")" = 1
  test "$(sqlite3 -readonly "$db" 'PRAGMA integrity_check')" = ok
  test -z "$(sqlite3 -readonly "$db" 'PRAGMA foreign_key_check')"
)
echo "PASS: a fresh candidate store accepts writes from the previous package and reopens"
echo "PASS: archived assignments stay inactive on rollback and retain evidence after upgrade"
echo "PASS: disabled continuation cannot be restored after rollback and re-upgrade"
echo "PASS: a saved conversation title survives new, old and new with the old CLI still working"
echo "PASS: pause survives rollback and refresh; only the current assignment can be reserved once"
echo "PASS: packaged upgrade and rollback, loader imports, holds, history and preferences (old coordinator: $full)"
