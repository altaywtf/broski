"""Exercise the installed launcher in a disposable namespace with same-UID synthetic files."""

from contextlib import suppress
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys

from run import daemon, enter, installation, process, read


def probe(root, program):
    with subprocess.Popen([program, "/state", "i1", "--supervised"], cwd=root, preexec_fn=enter,
                          env={}, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as app:
        out, err = app.communicate(timeout=5)
        assert app.returncode == 0 and not err, (app.returncode, out, err)
        result = dict(line.split() for line in out.decode().splitlines())
        assert int(result.pop("pid")) == app.pid
        return result


def boundary(root, binary):
    directory = root / "ambient/fixture"
    directory.mkdir()
    os.chown(directory, 65534, 65534)
    names = ("broski.db", "broski.db-journal", "broski.db-wal", "broski.db-shm", "control", "evidence")
    for name in names:
        path = directory / name
        path.write_bytes(b"synthetic")
        os.chown(path, 65534, 65534)
    (root / "state/alias").symlink_to("/ambient/fixture/broski.db")
    shutil.copy2(binary, root / "broski-helper")
    operations = "database journal write truncate rename remove create list mode state-link".split()
    restricted = probe(root, "/broski-launcher")
    assert restricted == dict.fromkeys(operations, "denied"), restricted
    assert sorted(p.name for p in directory.iterdir()) == sorted(names)
    assert all((directory / name).read_bytes() == b"synthetic" for name in names)
    direct = probe(root, "/broski-helper")
    assert direct == dict.fromkeys(operations, "allowed"), direct
    assert not (directory / "evidence").exists() and not (directory / "broski.db-shm").stat().st_size
    print("PASS same PID, metadata visible, denied under launcher and allowed without:", *operations)


def installed(root, db, binary):
    state = root / "state"
    launcher = root / "broski-launcher"
    saved = root / "installed-launcher"
    launcher.rename(saved)
    shutil.copy2(binary, launcher)
    with process(root, "--pair", "first") as app:
        read(app, "unavailable")
    assert db.execute("SELECT reason,outcome FROM children").fetchall() == [("startup", "exit:125")]
    assert not (state / "ownership.db").exists()
    print("PASS Landlock unavailable: startup refused before helper state opened")
    saved.replace(launcher)
    files = ("ownership.db", "turns.db", "sessions.db")
    for cycle in range(4):
        if cycle == 1:
            (root / "usr").mkdir(exist_ok=True)
            (root / "lib64").rename(root / "usr/lib64")
            (root / "lib64").symlink_to("/usr/lib64")
        if cycle == 2:
            loader = root / "usr/lib64/ld-linux-x86-64.so.2"
            target = root / "lib/x86_64-linux-gnu" / loader.name
            loader.rename(target)
            loader.symlink_to("/ambient/broski.db")
            refused = subprocess.run(["/broski-launcher", "/state", "i1", "--supervised"], cwd=root,
                                     preexec_fn=enter, env={}, input=b"", capture_output=True, timeout=5)
            assert refused.returncode == 125 and not refused.stdout and not refused.stderr
            loader.unlink()
            loader.symlink_to("/" + str(target.relative_to(root)))
        if cycle == 3:
            (root / "lib").rename(root / "usr/lib")
            (root / "lib").symlink_to("/usr/lib")
        with daemon(root, db) as d:
            child = Path("/proc", str(d.pid))
            assert (child / "exe").samefile(root / "broski-helper")
            assert not (child / "environ").read_bytes()
            assert "NoNewPrivs:\t1" in (child / "status").read_text()
            with suppress(FileNotFoundError):
                assert not os.readlink(child / "fd/3").endswith("/net/dev")
            home = state / (state / "active-home").read_text().split(":")[0]
            assert home.is_dir()
        assert not home.exists() and not (state / "active-home").exists()
        current = [(state / name).stat().st_ino for name in files]
        assert all((state / name).stat().st_mode & 0o777 == 0o600 for name in files)
        if cycle:
            assert current == original
        original = current
    print("PASS four loader layouts, unexpected target refused, supervised PID, empty environment, "
          "state creation, reopen and home cleanup")


if __name__ == "__main__":
    if not __debug__ or os.getpid() != 1 or socket.if_nameindex() != [(1, "lo")]:
        raise SystemExit("requires assertions and unshare -mnpf --mount-proc")
    daemon_path, probe_path = (Path(arg).resolve() for arg in sys.argv[1:])
    with installation(daemon_path) as (root, db):
        boundary(root, probe_path)
    with installation(daemon_path) as (root, db):
        installed(root, db, probe_path)
