#!/usr/bin/env bash
set -euo pipefail
if (( $# < 1 )); then
  echo "usage: $0 CANDIDATE.tar.gz [PREVIOUS.tar.gz ...]" >&2
  exit 2
fi
candidate=$1
shift
unset BROSKI_LAB_DIRECT BROSKI_LAB_SLICE
version=$(opencode --version)
case "$version" in
  'opencode v2.7.0'|'2.7.0') ;;
  *) echo "Expected OpenCode 2.7.0, found $version" >&2; exit 2 ;;
esac
digest=$(shasum -a 256 "$candidate")
echo "Verifying $version with $digest"
bun helper/fixture/companion.ts "$candidate"
BROSKI_LAB_SLICE=1 bun helper/fixture/companion.ts "$candidate"
for previous in "$@"; do
  echo "Rollback target: $(shasum -a 256 "$previous")"
  bash packaging/test-upgrade.sh "$previous" "$candidate"
done
if (( $# == 0 )); then
  echo "Rollback unverified: no previous archive supplied."
fi
echo "$digest" | shasum -a 256 -c -
