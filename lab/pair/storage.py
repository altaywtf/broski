"""Exercise the installed launcher in a disposable namespace with same-UID synthetic files."""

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
    instance = "i" + str(db.execute("SELECT instance FROM identity").fetchone()[0])
    print("runtime files", [p.name for p in (root / "lib/x86_64-linux-gnu").iterdir()])
    if shutil.which("strace"):
        command = ["strace", "-f", "-e", "trace=%file", "-e", "status=failed",
                   sys.executable, "-I", "-c",
                   "import os; os.chroot('.'); os.chdir('/ambient'); os.setgroups([]); os.setgid(65534); os.setuid(65534); "
                   f"os.execve('/broski-launcher',['/broski-launcher','/state','{instance}','--supervised'],{{}})"]
        result = subprocess.run(command, cwd=root, input=b"", capture_output=True, timeout=15)
        print("diagnostic", result.returncode, result.stdout[:80],
              [line for line in result.stderr.splitlines() if b"EACCES" in line or b"EPERM" in line][-30:])
        print("diagnostic end", result.stderr[-800:])
    else:
        result = subprocess.run(["/broski-launcher", "/state", instance, "--supervised"], cwd=root,
                                preexec_fn=enter, env={}, input=b"", capture_output=True, timeout=15)
        print("diagnostic", result.returncode, result.stdout[:80], result.stderr[:500])
    print("state", [p.name for p in state.iterdir()])
    files = ("ownership.db", "turns.db", "sessions.db")
    for cycle in range(2):
        with daemon(root, db) as d:
            child = Path("/proc", str(d.pid))
            assert (child / "exe").samefile(root / "broski-helper")
            assert not (child / "environ").read_bytes()
            assert "NoNewPrivs:\t1" in (child / "status").read_text()
            home = state / (state / "active-home").read_text().split(":")[0]
            assert home.is_dir()
        assert not home.exists() and not (state / "active-home").exists()
        current = [(state / name).stat().st_ino for name in files]
        if cycle:
            assert current == original
        original = current
    print("PASS supervised PID, empty environment, state creation, reopen and home cleanup")


if __name__ == "__main__":
    if not __debug__ or os.getpid() != 1 or socket.if_nameindex() != [(1, "lo")]:
        raise SystemExit("requires assertions and unshare -mnpf --mount-proc")
    daemon_path, probe_path = (Path(arg).resolve() for arg in sys.argv[1:])
    with installation(daemon_path) as (root, db):
        boundary(root, probe_path)
    with installation(daemon_path) as (root, db):
        installed(root, db, probe_path)
