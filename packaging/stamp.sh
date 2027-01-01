#!/usr/bin/env bash
# Replace the placeholder version in a disposable checkout before building.
# desktop/plugin.toml stays as it is: OpenCode Desktop asks people to enable
# the plugin again whenever its files change.
set -euo pipefail
version=$1
[[ $version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || {
  echo "Not a release version: $version" >&2
  exit 1
}
stamp() {
  local file=$1 old=$2 new=$3 text
  text=$(cat "$file")
  [[ $(grep -cF "$old" "$file") == 1 ]] || { echo "Expected one placeholder version in $file" >&2; exit 1; }
  printf '%s\n' "${text/"$old"/$new}" > "$file"
}
stamp package.blood 'version: "0.0.0"' "version: \"$version\""
stamp src/companion.blood '"broski 0.0.0"' "\"broski $version\""
