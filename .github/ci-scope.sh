#!/usr/bin/env bash
set -euo pipefail

# Decide whether a pull request or main push can skip the heavy verification jobs.
# Only changes whose complete diff is known documentation or artwork may skip;
# everything else, including unknown, empty or unverified diffs, runs.
run=true
case ${GITHUB_EVENT_NAME:-} in
  pull_request)
    if git rev-parse --verify --quiet HEAD^1 >/dev/null &&
      git rev-parse --verify --quiet HEAD^2 >/dev/null &&
      files=$(git diff --name-only --no-renames HEAD^1 HEAD); then
      [[ -n "$files" ]] || files=
    else
      echo "not a pull request merge commit; running full validation" >&2
      files=
    fi
    ;;
  push)
    before=${EVENT_BEFORE:-}
    if [[ -n "$before" && ! $before =~ ^0+$ ]] &&
      git cat-file -e "$before^{commit}" 2>/dev/null &&
      git merge-base --is-ancestor "$before" HEAD &&
      files=$(git diff --name-only --no-renames "$before" HEAD); then
      [[ -n "$files" ]] || files=
    else
      echo "not a verified main push range; running full validation" >&2
      files=
    fi
    ;;
  *)
    files=
    ;;
esac

if [[ -n "${files:-}" ]]; then
  run=false
  while IFS= read -r path; do
    case "$path" in
      README.md|docs/*.md|assets/icon.png|assets/banner.png) ;;
      *) run=true; break ;;
    esac
  done <<< "$files"
fi

echo "run=$run" >> "$GITHUB_OUTPUT"
