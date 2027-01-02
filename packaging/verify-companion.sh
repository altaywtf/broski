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
bash packaging/test-project-paths.sh "$candidate"
bun plugin/fixture/companion.ts "$candidate"
BROSKI_LAB_SLICE=1 bun plugin/fixture/companion.ts "$candidate"
BROSKI_LAB_SLICE=continuation bun plugin/fixture/companion.ts "$candidate"
(
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  tar -xzf "$candidate" -C "$work" bin/broski
  mkdir "$work/home"
  cli() { env -i HOME="$work/home" "$work/bin/broski" "$@" </dev/null; }
  usage=$(cli --help)
  [[ $usage == 'Broski for OpenCode'* && $usage != *daemon* ]]
  for command in setup adopt track brief verify-outcome handoff-remote untrack coordinator model detach; do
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
  plugins="$work/home/.config/opencode/plugins"
  folder="$plugins/broski"
  check_plugin() {
    test "$(mode "$folder")" = 700
    test "$(ls "$folder")" = "$(printf '%s\n' host.js index.js init.js open.js plugin.toml)"
    for file in "$folder"/*; do
      test "$(mode "$file")" = 600
      [[ $(head -n 1 "$file") == *' Managed by broski setup' ]]
    done
    grep -Fxq 'id = "broski"' "$folder/plugin.toml"
    grep -Fxq "version = \"$("$work/bin/broski" --version | cut -d' ' -f2)\"" "$folder/plugin.toml"
  }
  old_links() {
    mkdir -m 700 "$plugins/broski-links"
    printf '%s\n' '# Managed by broski setup' > "$plugins/broski-links/plugin.toml"
    printf '%s\n' '// Managed by broski setup' | tee "$plugins/broski-links/init.js" > "$plugins/broski-links/open.js"
    chmod 600 "$plugins/broski-links"/*
  }
  cli setup >/dev/null
  check_plugin
  test "$(ls "$plugins")" = broski
  snapshot=$(cat "$folder"/* | shasum -a 256)

  old_links
  cli setup >/dev/null
  check_plugin
  test "$(ls "$plugins")" = broski
  test "$(cat "$folder"/* | shasum -a 256)" = "$snapshot"

  old_links
  echo mine > "$plugins/broski-links/init.js"
  echo mine > "$plugins/broski-links/notes.txt"
  grep -Fq "Left $plugins/broski-links because" <<< "$(cli setup)"
  check_plugin
  test "$(ls "$plugins/broski-links")" = "$(printf '%s\n' init.js notes.txt)"
  test "$(cat "$plugins/broski-links"/*)" = "$(printf 'mine\nmine')"
  rm -r "$plugins/broski-links"

  old_links
  chmod 755 "$plugins/broski-links"
  grep -Fq "Left $plugins/broski-links because" <<< "$(cli setup)"
  test "$(ls "$plugins/broski-links")" = "$(printf '%s\n' init.js open.js plugin.toml)"
  rm -r "$plugins/broski-links"

  old_links
  printf '%s\n' 'unmanaged' > "$folder/init.js"
  status=0
  cli setup >/dev/null 2>&1 || status=$?
  test "$status" = 2
  test "$(cat "$folder/init.js")" = 'unmanaged'
  test "$(ls "$plugins/broski-links")" = "$(printf '%s\n' init.js open.js plugin.toml)"
  echo 'PASS: setup installs one plugin, replaces the old links plugin and keeps files it did not write'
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
