#!/usr/bin/env bash
# Run only on disposable hosted runners. Test with an isolated OpenCode service.
set -euo pipefail
version=$1
test "$(uname -sm)" = "Darwin arm64"
asset=opencode-darwin-arm64.zip
supported=$(jq -er '.dependencies["@opencode/client"]' plugin/package.json)
digest=241b846a3008c6b5ca091f50d9cedcfcebd21b298d51e9b83c451bb2821a055c

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -qfsSL --max-time 180 --retry 2 -o "$work/$asset" \
  "https://github.com/anomalyco/opencode/releases/download/v$supported/$asset"
echo "$digest  $work/$asset" | shasum -a 256 -c -
tar -xf "$work/$asset" -C "$work"
test -x "$work/opencode"
archive="dist/homebrew-broski/broski-$version.tar.gz"
tar -tzf "$archive" | sort > "$work/layout"
printf '%s\n' bin/ bin/broski share/ share/broski/ \
  share/broski/{LICENSE,LICENSE.effect,LICENSE.opencode,NOTICES,server.js,blood/,desktop/} \
  share/broski/blood/{LICENSE,THIRD-PARTY-NOTICES.md,UNICODE-LICENSE.txt} \
  share/broski/desktop/{host.js,init.js,open.js,plugin.toml} | sort | diff - "$work/layout"
tar -xzf "$archive" -C "$work" bin/broski
bin=$work/bin/broski
file "$bin"
test "$("$bin" --version)" = "broski $version"
codesign --verify --strict "$bin"
test "$(lipo -archs "$bin")" = arm64
test "$(otool -L "$bin" | awk 'NR>1 {print $1}')" = /usr/lib/libSystem.B.dylib

previous=broski-0.1.0-macos-arm64.tar.gz
previous_digest=046c180a563a06dca647e9ec0933ef6eab224931730cd84f324410b4f117538b
curl -qfsSL --max-time 180 --retry 2 -o "$work/$previous" \
  "https://github.com/altaywtf/broski/releases/download/v0.1.0/$previous"
echo "$previous_digest  $work/$previous" | shasum -a 256 -c -
PATH="$work:$PATH" bash packaging/verify-companion.sh "$archive" "$work/$previous"

mkdir -p dist/release
cp "$archive" "dist/release/broski-$version-macos-arm64.tar.gz"
cd dist/release
shasum -a 256 "broski-$version-macos-arm64.tar.gz" > SHA256SUMS
