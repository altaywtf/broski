#!/usr/bin/env bash
set -euo pipefail
if (( $# < 1 )); then
  echo "usage: $0 CANDIDATE.tar.gz [PREVIOUS.tar.gz ...]" >&2
  exit 2
fi
candidate=$1
shift
unset BROSKI_LAB_SLICE
version=$(opencode --version)
expected=$(jq -er '.dependencies["@opencode/client"]' plugin/package.json)
case "$version" in
  "opencode v$expected"|"$expected") ;;
  *) echo "Expected OpenCode $expected, found $version" >&2; exit 2 ;;
esac
digest=$(shasum -a 256 "$candidate")
echo "Verifying $version with $digest"
bun plugin/fixture/companion.ts "$candidate"
BROSKI_LAB_SLICE=1 bun plugin/fixture/companion.ts "$candidate"
(
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  tar -xzf "$candidate" -C "$work" bin/broski
  mkdir "$work/home"
  cli() { env -i HOME="$work/home" "$work/bin/broski" "$@" </dev/null; }
  usage=$(cli --help)
  [[ $usage == 'Broski for OpenCode'* && $usage != *daemon* ]]
  for command in setup adopt track brief verify-outcome acknowledge handoff-remote untrack coordinator model detach; do
    grep -Eq "^  $command( |$)" <<< "$usage"
  done
  test "$(cli -h)" = "$usage"
  test "$(cli help)" = "$usage"
  test "$(cli)" = "$usage"
  reject() {
    local status=0
    cli "$@" >/dev/null 2>&1 || status=$?
    test "$status" = 2
  }
  reject help extra
  reject --help extra
  reject ci example/test
  for op in typo daemon talk init doctor pair chat correct stop status; do
    reject "$op"
  done
  test -z "$(ls -A "$work/home")"
  echo 'PASS: companion usage and rejected commands leave the home unchanged'
)

(
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  tar -xzf "$candidate" -C "$work"
  mkdir "$work/home"
  cli() { env -i HOME="$work/home" "$work/bin/broski" "$@" </dev/null; }
  mode() { if [[ $(uname -s) == Darwin ]]; then stat -f %Lp "$1"; else stat -c %a "$1"; fi; }
  folder="$work/home/.config/opencode/plugins/broski-links"
  cli setup >/dev/null
  test "$(mode "$folder")" = 700
  test "$(mode "$folder/plugin.toml")" = 600
  test "$(mode "$folder/init.js")" = 600
  test "$(mode "$folder/open.js")" = 600
  test "$(head -n 1 "$folder/plugin.toml")" = '# Managed by broski setup'
  test "$(head -n 1 "$folder/init.js")" = '// Managed by broski setup'
  test "$(head -n 1 "$folder/open.js")" = '// Managed by broski setup'
  snapshot=$(cat "$folder/plugin.toml" "$folder/init.js" "$folder/open.js" | shasum -a 256)
  cli setup >/dev/null
  test "$(mode "$folder")" = 700
  test "$(mode "$folder/plugin.toml")" = 600
  test "$(mode "$folder/init.js")" = 600
  test "$(mode "$folder/open.js")" = 600
  test "$(cat "$folder/plugin.toml" "$folder/init.js" "$folder/open.js" | shasum -a 256)" = "$snapshot"
  printf '%s\n' 'unmanaged' > "$folder/init.js"
  chmod 600 "$folder/init.js"
  status=0
  cli setup >/dev/null 2>&1 || status=$?
  test "$status" = 2
  test "$(cat "$folder/init.js")" = 'unmanaged'
  test "$(head -n 1 "$folder/plugin.toml")" = '# Managed by broski setup'
  echo 'PASS: setup installs managed desktop plugin files, is idempotent and refuses unmanaged files'
)
for previous in "$@"; do
  echo "Rollback target: $(shasum -a 256 "$previous")"
  bash packaging/test-upgrade.sh "$previous" "$candidate"
  bun plugin/fixture/companion.ts "$candidate" "$previous"
done
if (( $# == 0 )); then
  echo "Rollback unverified: no previous archive supplied."
fi
echo "$digest" | shasum -a 256 -c -
