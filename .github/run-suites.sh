#!/usr/bin/env bash
set -euo pipefail

# Each suite owns a namespace and temporary root. Only helper waits can overlap
# without competing with the installed clients' provider deadlines.
jobs=1
case "$1" in
  coordination)
    command=(sudo /tmp/installed-pair)
    suites=(run storage due)
    ;;
  conversations)
    command=(sudo /tmp/installed-pair)
    suites=(clients answers)
    ;;
  helper)
    jobs=3
    command=(sudo unshare -mn /tmp/helper-test)
    suites=(auxiliary-quota auxiliary-drift turns startup journal providers markers missing drift misroute)
    ;;
  *) exit 2 ;;
esac

printf '%s\n' "${suites[@]}" | xargs -P "$jobs" -n 1 bash -c '
  set -o pipefail
  suite=${!#}
  echo "Starting $suite"
  start=$SECONDS
  if "$@" 2>&1 | sed -u "s/^/[$suite] /"; then
    echo "Passed $suite in $((SECONDS - start))s"
  else
    echo "::error::$suite failed after $((SECONDS - start))s"
    exit 1
  fi
' run-suite "${command[@]}"
