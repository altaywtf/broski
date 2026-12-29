#!/bin/sh
set -eu

# MCP SDK 0.5.0. Keep the verified archive pristine for offline builds.
rev=7481aca68ed6e1868e135516174718ca8a8368c2
sha=f284a2c2c6c28dc67b374594a4aa1adc023da87982d89b5b8f5708530ca44c9d
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
case "$1" in
    fetch) curl -q -fsSL --max-time 60 "https://codeload.github.com/reality-tunnel/mcp-blood-sdk/tar.gz/$rev" -o "$work/sdk.tar.gz" ;;
    build) cp sdk.tar.gz "$work/" ;;
    *) exit 2 ;;
esac
cp -R client workspace.blood package.lock http.patch "$work/"
(
    cd "$work"
    echo "$sha  sdk.tar.gz" | shasum -a 256 -c -
    tar xzf sdk.tar.gz --strip-components=1 "mcp-blood-sdk-$rev/mcp" "mcp-blood-sdk-$rev/LICENSE"
    git apply --no-index http.patch
    if test "$1" = fetch; then
        blood pkg fetch
    else
        blood --frozen build subscriber.main -o subscriber
    fi
)
if test "$1" = fetch; then
    mv "$work/sdk.tar.gz" sdk.tar.gz
else
    mv "$work/subscriber" ../native/subscriber
fi
