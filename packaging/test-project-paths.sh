#!/usr/bin/env bash
# Exercise the shipped CLI in isolation. No service is started or contacted.
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tar -xzf "$1" -C "$work"
mkdir -m 700 "$work/home"
cli() { env -i HOME="$work/home" "$work/bin/broski" "$@" </dev/null; }
reject() {
  local status=0
  cli track ses_bad task "$@" >/dev/null || status=$?
  test "$status" = 2
}
cli setup
cli adopt ses_home
origin=https://fixture.invalid
file=$work/service.json
touch "$file"
chmod 600 "$file"
for path in 'C:\My Repo\src' 'd:/My Repo/src' '/project'; do
  cli track ses_test task "$origin" fixture 1 "$path" remote fixture
  cli --sources ses_home | jq -e --arg path "$path" 'length == 1 and (.[0].owner | fromjson | .directory == $path)'
  cli untrack ses_test
  if [[ "$path" != /* ]]; then reject "$file" fixture 1 "$path" peer; fi
done
for path in 'C:' 'C:repo' '1:/repo' 'repo' '\repo' '\\host\share' '//host/share' \
  '/\host\share' '\/host/share' '\\?\C:\repo' '/\.\C:\repo'; do
  reject "$origin" fixture 1 "$path" remote fixture
done
reject 'C:\service.json' fixture 1 /project peer
cli track ses_local task "$file" fixture 1 /project peer
echo 'PASS: only HTTPS accepts drive-rooted project directories'
