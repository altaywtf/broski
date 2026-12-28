#!/bin/sh
set -eu

case "$(blood --version)" in
    "blood 0.0.25 "*) ;;
    *) echo "Expected Blood 0.0.25" >&2; exit 1 ;;
esac

src=${1:?pass a fresh Blood v0.0.25 source tree}
test ! -e "$src/apps/storage"
lab=$(dirname "$0")
mkdir -p "$lab/sqlite"
sqlite="$lab/../../native/sqlite"
cp "$sqlite/sqlite3.h" "$sqlite/libbroski_sqlite.a" "$lab/sqlite/"
cp -R "$lab/driver" "$src/apps/storage"
cd "$src/apps/storage"
blood build storage.main -o ../../storage-probe
