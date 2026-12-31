#!/usr/bin/env bash
# Run only on disposable hosted runners. Test with an isolated OpenCode service.
set -euo pipefail
target=$1
version=$2
case "$target:$(uname -sm)" in
  "macos-arm64:Darwin arm64")
    asset=opencode-darwin-arm64.zip
    digest=241b846a3008c6b5ca091f50d9cedcfcebd21b298d51e9b83c451bb2821a055c ;;
  "linux-x64:Linux x86_64")
    asset=opencode-linux-x64.tar.gz
    digest=da3079ad0a80fa2c4c751ac5a14e1d6f7877f2529cbc417a039fe563e7171c60 ;;
  "linux-arm64:Linux aarch64")
    asset=opencode-linux-arm64.tar.gz
    digest=15ed34ebf68256a86b808ccbd99d32e9ab654186487c06d8199acb662edb498a ;;
  *) exit 1 ;;
esac

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -qfsSL --max-time 180 --retry 2 -o "$work/$asset" \
  "https://github.com/anomalyco/opencode/releases/download/v2.7.0/$asset"
echo "$digest  $work/$asset" | shasum -a 256 -c -
tar -xf "$work/$asset" -C "$work"
test -x "$work/opencode"
archive="dist/homebrew-broski/broski-$version.tar.gz"
tar -xzf "$archive" -C "$work" bin/broski
bin=$work/bin/broski
file "$bin"
test "$("$bin" --version)" = "broski $version"
if [[ $target == macos-* ]]; then
  codesign --verify --strict "$bin"
  otool -L "$bin"
  test "$(otool -L "$bin" | awk 'NR>1 {print $1}' | sort)" = \
    "$(printf '%s\n' /usr/lib/libSystem.B.dylib /usr/lib/libcurl.4.dylib | sort)"
  PATH="$work:$PATH" bun helper/fixture/companion.ts "$archive"
else
  readelf -d "$bin" | grep NEEDED
  readelf -d "$bin" | awk '/NEEDED/ && !/\[lib(c\.so\.6|m\.so\.6|curl\.so\.4|gcc_s\.so\.1)\]/ {exit 1}'
  # The fixture and its child share only loopback. Drop privilege before Bun.
  sudo unshare -n bash -ec '
    ip link set lo up
    exec sudo -u "$1" env -i PATH="$2" HOME="$3" BROSKI_LAB_NETNS=1 \
      bun helper/fixture/companion.ts "$4"
  ' _ "$(id -un)" "$work:$PATH" "$work" "$archive"
fi

mkdir -p dist/release
cp "$archive" "dist/release/broski-$version-$target.tar.gz"
