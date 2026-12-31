#!/usr/bin/env bash
# Disposable hosted runners only. Never install into a developer's tap or home.
set -euo pipefail
[[ ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
mode=$1
archive=$2
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tar -xzf "$archive" -C "$work"

check() {
  local prefix home loader
  prefix=$(cd "$1" && pwd -P)
  cmp "$work/bin/broski" "$prefix/bin/broski"
  diff -r "$work/share/broski" "$prefix/share/broski"
  home=$(mktemp -d "$work/home.XXXXXXXX")
  test "$("$prefix/bin/broski" --version)" = "broski $VERSION"
  env -i HOME="$home" PATH=/usr/bin:/bin "$prefix/bin/broski" setup
  loader="$home/.config/opencode/plugins/broski/index.js"
  grep -F "\"$prefix/share/broski/server.js\"" "$loader"
  grep -F "\"$prefix/bin/broski\"" "$loader"
  for file in init.js open.js plugin.toml; do
    test -f "$home/.config/opencode/plugins/broski-links/$file"
  done
}

export HOMEBREW_NO_AUTO_UPDATE=1
tap="$(brew --repository)/Library/Taps/altaywtf/homebrew-broski"
mkdir -p "$(dirname "$tap")"
mkdir "$tap"
case $mode in
  local) cp -R dist/homebrew-broski/. "$tap/" ;;
  published)
    tool="github:$GITHUB_REPOSITORY@$VERSION"
    clean_mise() { env -i HOME="$work/mise-home" PATH="$PATH" mise "$@"; }
    mkdir "$work/mise-home"
    clean_mise use -g "$tool"
    prefix=$(clean_mise where "$tool")
    test "$(clean_mise which broski)" = "$prefix/bin/broski"
    check "$prefix"

    url="https://github.com/$GITHUB_REPOSITORY/releases/download/v$VERSION/$archive"
    digest=$(shasum -a 256 "$archive" | cut -d' ' -f1)
    mkdir "$tap/Formula"
    sed -e "s|^  url .*|  url \"$url\"|" -e "s/@VERSION@/$VERSION/" -e "s/@SHA256@/$digest/" \
      "$(dirname "$0")/broski.rb.in" > "$tap/Formula/broski.rb"
    ;;
  *) exit 1 ;;
esac
brew install --formula altaywtf/broski/broski
check "$(brew --prefix altaywtf/broski/broski)"
