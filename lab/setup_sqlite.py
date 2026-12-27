"""Fetch and build the pinned SQLite amalgamation for the native lab."""

import hashlib
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import urllib.request
import zipfile

NAME = "sqlite-amalgamation-3550000"
SHA3 = "d1ae05ff834bde94ce8d795034d3727ea12fae09711b96703539ba580b824214"
DEST = Path(__file__).resolve().parents[1] / "native/sqlite"


def setup():
    with urllib.request.urlopen(f"https://www.sqlite.org/2026/{NAME}.zip", timeout=60) as stream:
        data = stream.read()
    if hashlib.sha3_256(data).hexdigest() != SHA3:
        raise SystemExit("SQLite amalgamation SHA3-256 mismatch")
    DEST.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=DEST) as tmp:
        work = Path(tmp)
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            for name in ("sqlite3.c", "sqlite3.h"):
                (work / name).write_bytes(archive.read(f"{NAME}/{name}"))
        subprocess.run([
            os.environ.get("BLOOD_CC", "clang"), "-O2", "-fPIC", "-DSQLITE_ENABLE_FTS5",
            *(["-mmacosx-version-min=15.0"] if sys.platform == "darwin" else []),
            "-DSQLITE_THREADSAFE=1", "-DSQLITE_OMIT_LOAD_EXTENSION", "-c", "sqlite3.c",
        ], cwd=work, check=True)
        subprocess.run(["ar", "rcs", "libbroski_sqlite.a", "sqlite3.o"], cwd=work, check=True)
        for name in ("sqlite3.h", "libbroski_sqlite.a"):
            (work / name).replace(DEST / name)


if __name__ == "__main__":
    setup()
