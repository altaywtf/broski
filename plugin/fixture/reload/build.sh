#!/usr/bin/env bash
# Regenerate the bundled old builds used by plugin/reload.test.ts.
# Needs git history for the three commits; the committed outputs are used offline.
set -euo pipefail
out=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$out/../../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

build() {
  local commit=$1 prefix=$2 name=$3
  local src="$tmp/$name"
  mkdir -p "$src"
  git -C "$root" show "$commit:$prefix/service.ts" > "$src/service.ts"
  git -C "$root" show "$commit:$prefix/projects.ts" > "$src/projects.ts"
  cat > "$src/entry.ts" <<'EOF'
export * from "./projects"
export * from "./service"
EOF
  bun build "$src/entry.ts" --target=node --minify --format=esm \
    --external effect --external @opencode/client --external @opencode/client/service \
    --outfile "$tmp/$name.js"
  {
    printf '// Generated from %s:%s/{service,projects}.ts by plugin/fixture/reload/build.sh; do not edit.\n' "$commit" "$prefix"
    cat "$tmp/$name.js"
  } > "$out/$name.js"
}

build 5a7dd2e helper 5a7dd2e
build 2bb028a plugin 2bb028a
build 779a3ad plugin 779a3ad
