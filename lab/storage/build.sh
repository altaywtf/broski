#!/bin/sh
set -eu

case "$(blood --version)" in
    "blood 0.0.25 "*) ;;
    *) echo "Expected Blood 0.0.25" >&2; exit 1 ;;
esac

src=${1:?pass a fresh Blood v0.0.25 source tree}
test ! -e "$src/apps/storage"
cp -R "$(dirname "$0")/driver" "$src/apps/storage"
cd "$src/apps/storage"
blood build storage.main -o ../../storage-probe
