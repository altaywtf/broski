#!/usr/bin/env bash
# Disposable hosted runners only. Never install into a developer's tap or home.
set -euo pipefail
[[ ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
mode=$1
archive=$2
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tar -xzf "$archive" -C "$work"

check_payload() {
  local prefix
  prefix=$(cd "$1" && pwd -P)
  cmp "$work/bin/broski" "$prefix/bin/broski"
  diff -r "$work/share/broski" "$prefix/share/broski"
  test "$("$prefix/bin/broski" --version)" = "broski $VERSION"
}

setup_home() {
  local home
  home=$(mktemp -d "$work/home.XXXXXXXX")
  env -i HOME="$home" PATH=/usr/bin:/bin "$1/bin/broski" setup >&2
  printf '%s\n' "$home"
}

prove_loader() {
  local home=$1 loader server bin
  loader="$home/.config/opencode/plugins/broski/index.js"
  server=$(sed -n 's/^import create from "\(.*\)"$/\1/p' "$loader")
  bin=$(sed -n 's/^export default create("\(.*\)")$/\1/p' "$loader")
  test -n "$server"
  test -n "$bin"
  test -f "$server" || { echo "Loader server path is missing: $server" >&2; return 1; }
  test -x "$bin" || { echo "Loader binary path is not executable: $bin" >&2; return 1; }
  test "$("$bin" --version)" = "broski $VERSION" || {
    echo "Loader binary failed to run: $bin" >&2
    return 1
  }
}

check_loader() {
  local home=$1 expected=$2 loader
  loader="$home/.config/opencode/plugins/broski/index.js"
  grep -F "\"$expected/share/broski/server.js\"" "$loader"
  grep -F "\"$expected/bin/broski\"" "$loader"
  for file in init.js open.js plugin.toml; do
    test -f "$home/.config/opencode/plugins/broski-links/$file"
  done
  prove_loader "$home"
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
    where=$(clean_mise where "$tool")
    test "$(clean_mise which broski)" = "$where/bin/broski"
    prefix=$(cd "$where" && pwd -P)
    check_payload "$prefix"
    home=$(setup_home "$prefix")
    check_loader "$home" "$prefix"

    url="https://github.com/$GITHUB_REPOSITORY/releases/download/v$VERSION/$archive"
    digest=$(shasum -a 256 "$archive" | cut -d' ' -f1)
    mkdir "$tap/Formula"
    sed -e "s|^  url .*|  url \"$url\"|" -e "s/@VERSION@/$VERSION/" -e "s/@SHA256@/$digest/" \
      "$(dirname "$0")/broski.rb.in" > "$tap/Formula/broski.rb"
    ;;
  *) exit 1 ;;
esac
brew install --formula altaywtf/broski/broski
brew_opt=$(brew --prefix altaywtf/broski/broski)
brew_prefix=$(cd "$brew_opt" && pwd -P)
check_payload "$brew_prefix"
home=$(setup_home "$brew_prefix")
if [[ $mode == local ]]; then
  prove_loader "$home"
  old_prefix=$brew_prefix
  next=$(awk -F. '{ print $1 "." $2 "." ($3 + 1) }' <<< "$VERSION")
  cp "$archive" "$tap/broski-$next.tar.gz"
  digest=$(shasum -a 256 "$tap/broski-$next.tar.gz" | cut -d' ' -f1)
  sed -e "s|^  url .*|  url \"file://$tap/broski-$next.tar.gz\"|" \
    -e "s/@VERSION@/$next/g" -e "s/@SHA256@/$digest/g" \
    "$(dirname "$0")/broski.rb.in" > "$tap/Formula/broski.rb"
  brew upgrade --formula altaywtf/broski/broski
  brew cleanup
  test ! -e "$old_prefix" || {
    echo "Old Homebrew keg was not removed: $old_prefix" >&2
    exit 1
  }
  brew_opt=$(brew --prefix altaywtf/broski/broski)
  brew_prefix=$(cd "$brew_opt" && pwd -P)
  test "$brew_prefix" != "$old_prefix"
  check_payload "$brew_prefix"
  prove_loader "$home"
fi
check_loader "$home" "$brew_opt"
