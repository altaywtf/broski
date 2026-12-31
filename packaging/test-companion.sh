#!/usr/bin/env bash
# Run only on disposable hosted runners. Test with an isolated OpenCode service.
set -euo pipefail
version=$1
test "$(uname -sm)" = "Darwin arm64"
asset=opencode-darwin-arm64.zip
digest=241b846a3008c6b5ca091f50d9cedcfcebd21b298d51e9b83c451bb2821a055c

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -qfsSL --max-time 180 --retry 2 -o "$work/$asset" \
  "https://github.com/anomalyco/opencode/releases/download/v2.7.0/$asset"
echo "$digest  $work/$asset" | shasum -a 256 -c -
tar -xf "$work/$asset" -C "$work"
test -x "$work/opencode"
archive="dist/homebrew-broski/broski-$version.tar.gz"
tar -tzf "$archive" | sort > "$work/layout"
printf '%s\n' bin/ bin/broski share/ share/broski/ \
  share/broski/{LICENSE,LICENSE.effect,LICENSE.opencode,NOTICES,server.js,blood/} \
  share/broski/blood/{LICENSE,THIRD-PARTY-NOTICES.md,UNICODE-LICENSE.txt} | sort | diff - "$work/layout"
tar -xzf "$archive" -C "$work" bin/broski
bin=$work/bin/broski
file "$bin"
test "$("$bin" --version)" = "broski $version"
codesign --verify --strict "$bin"
test "$(lipo -archs "$bin")" = arm64
test "$(otool -L "$bin" | awk 'NR>1 {print $1}' | sort)" = \
  "$(printf '%s\n' /usr/lib/libSystem.B.dylib /usr/lib/libcurl.4.dylib | sort)"
PATH="$work:$PATH" bun helper/fixture/companion.ts "$archive"
BROSKI_LAB_SLICE=1 PATH="$work:$PATH" bun helper/fixture/companion.ts "$archive"

mkdir -p dist/release
cp "$archive" "dist/release/broski-$version-macos-arm64.tar.gz"
cd dist/release
shasum -a 256 "broski-$version-macos-arm64.tar.gz" > SHA256SUMS
