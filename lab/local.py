"""Exercise installed offline commands in private synthetic instances."""

from contextlib import closing, contextmanager, ExitStack
from array import array
import fcntl
import json
import os
from pathlib import Path
import select
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
from time import monotonic, sleep, time

from run import ROOT


def command(root, op, code, message):
    result = subprocess.run([root / "broski", op], cwd=root, env={}, capture_output=True, timeout=5)
    assert result.returncode == code and message in result.stdout.decode() and not result.stderr, result


def invocation(root, binary):
    root.mkdir(mode=0o700)
    master, slave = os.openpty()
    try:
        result = subprocess.run([binary], cwd=root, env={}, stdin=slave, capture_output=True, timeout=3)
        assert result.returncode == 0 and b"Usage:" in result.stdout and not result.stderr, result
    finally:
        os.close(slave)
        os.close(master)
    result = subprocess.run([binary], cwd=root, env={}, input=b"", capture_output=True, timeout=3)
    assert result.returncode == 0 and not result.stdout and not result.stderr, result
    result = subprocess.run([binary, "typo"], cwd=root, env={}, capture_output=True, timeout=3)
    assert result.returncode == 2 and b"Usage:" in result.stdout, result
    assert not list(root.iterdir())
    subprocess.run([binary, "init"], cwd=root, env={}, check=True, capture_output=True, timeout=5)


@contextmanager
def daemon(root, *, pid_out=None):
    with subprocess.Popen([root / "broski", "daemon"], cwd=root, env={}, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE) as app:
        try:
            assert select.select([app.stdout], [], [], 6)[0]
            ready = app.stdout.readline()
            assert ready == b"Ready.\n", ready
            if pid_out is not None:
                pid_out.append(app.pid)
            yield json.loads((root / "broski.local").read_bytes())
            assert app.poll() is None
        finally:
            app.kill()
            app.wait(3)
            assert not app.stderr.read()


def connect(root):
    client = socket.socket(socket.AF_UNIX)
    client.settimeout(4)
    client.connect(str(root / "broski.sock"))
    return client


def proof(root, client):
    if sys.platform == "linux":
        with (root / "broski.local").open("rb") as record:
            assert client.sendmsg([b"!"], [(socket.SOL_SOCKET, socket.SCM_RIGHTS,
                                            array("i", [record.fileno()]))]) == 1


def line(client):
    data = bytearray()
    while not data.endswith(b"\n"):
        byte = client.recv(1)
        if not byte:
            break
        data.extend(byte)
    return bytes(data)


def setup(root, binary):
    root.mkdir(mode=0o700)
    shutil.copy2(binary, root / "broski")
    command(root, "doctor", 2, "Missing database")
    assert list(root.iterdir()) == [root / "broski"]
    root.chmod(0o755)
    command(root, "init", 2, "Unsafe")
    root.chmod(0o700)
    (root / "broski.db").symlink_to("missing")
    command(root, "init", 2, "Unsafe")
    (root / "broski.db").unlink()
    command(root, "init", 0, "Initialized")
    assert all(path.stat().st_mode & 0o777 == 0o600 for path in root.glob("broski.*"))
    marker = (root / "broski.local").read_bytes()
    command(root, "init", 0, "Already initialized")
    assert (root / "broski.local").read_bytes() == marker
    before = {p.name: p.stat().st_mtime_ns for p in root.iterdir()}
    command(root, "doctor", 1, "Offline")
    command(root, "status", 1, "Offline")
    assert before == {p.name: p.stat().st_mtime_ns for p in root.iterdir()}
    return json.loads(marker)["instance"]


def mismatch(root, other):
    path = root / "broski.db"
    saved = root / "original.db"
    path.rename(saved)
    shutil.copy2(other / "broski.db", path)
    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        assert db.execute("PRAGMA journal_mode=DELETE").fetchone() == ("delete",)
        db.execute("DELETE FROM grant_versions")
    before = path.read_bytes()
    for op in ("init", "daemon"):
        command(root, op, 2, "Instance mismatch")
        assert path.read_bytes() == before, f"{op} changed a foreign database"
        with closing(sqlite3.connect(f"file:{path}?mode=ro", uri=True)) as db:
            assert db.execute("PRAGMA journal_mode").fetchone() == ("delete",)
            assert db.execute("SELECT * FROM grant_versions").fetchall() == []
        assert not list(root.glob("broski.db-*"))
    path.replace(other / "broski.db")
    saved.rename(path)
    command(other, "init", 0, "Already initialized")
    with closing(sqlite3.connect(other / "broski.db")) as db:
        assert db.execute("SELECT * FROM grant_versions").fetchall() == [("terminal", 1)]

    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        original = json.loads((root / "broski.local").read_bytes())["instance"]
        foreign = json.loads((other / "broski.local").read_bytes())["instance"]
        db.execute("UPDATE identity SET instance=?", (foreign,))
        db.execute("DELETE FROM grant_versions")
        with closing(sqlite3.connect(f"file:{path}?immutable=1", uri=True)) as base:
            assert base.execute("SELECT instance FROM identity").fetchone() == (original,)
        for op in ("init", "daemon"):
            command(root, op, 2, "Instance mismatch")
            assert db.execute("SELECT * FROM grant_versions").fetchall() == []
        db.execute("UPDATE identity SET instance=?", (original,))
    command(root, "init", 0, "Already initialized")
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT * FROM grant_versions").fetchall() == [("terminal", 1)]


def exchange(root, request):
    with connect(root) as client:
        assert line(client).startswith(b"hello 1 ")
        proof(root, client)
        client.sendall(request)
        return line(client)


def status(pin):
    return b"status 1 " + json.dumps(pin, separators=(",", ":")).encode() + b"\n"


def hot_journal(root, binary):
    instance = setup(root, binary)
    path = root / "broski.db"
    subprocess.run([sys.executable, "-I", "-c", """
import os, sqlite3
db = sqlite3.connect("broski.db", isolation_level=None)
db.execute("PRAGMA journal_mode=DELETE")
db.execute("PRAGMA cache_size=5")
db.execute("CREATE TABLE spill AS SELECT zeroblob(4000) AS value FROM sqlite_schema")
db.execute("BEGIN IMMEDIATE")
db.execute("UPDATE spill SET value=randomblob(4000)")
os._exit(0)
"""], cwd=root, check=True, timeout=5)
    journal = root / "broski.db-journal"
    before = (path.read_bytes(), journal.read_bytes())
    with closing(sqlite3.connect(f"file:{path}?mode=ro", uri=True)) as db:
        try:
            db.execute("SELECT instance FROM identity").fetchone()
        except sqlite3.OperationalError as error:
            assert error.sqlite_errorname == "SQLITE_READONLY_ROLLBACK", error
        else:
            raise AssertionError("expected a hot journal")
    for op in ("init", "daemon"):
        command(root, op, 2, "Cannot verify database identity")
        assert before == (path.read_bytes(), journal.read_bytes())
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT instance FROM identity").fetchone() == (instance,)
    command(root, "init", 0, "Already initialized")


def timer(root):
    with closing(sqlite3.connect(root / "broski.db", isolation_level=None)) as db:
        db.execute("""INSERT INTO schedules(source,account,principal,audience,schedule,revision,zone,
                    origin,period,body,local,due,serial,state)
                    SELECT source,account,principal,audience,1,1,'UTC',unixepoch(),0,'fixture',
                    unixepoch(),unixepoch(),0,'active' FROM grants WHERE binding='terminal'""")
        deadline = monotonic() + 1.9
        while not db.execute("SELECT count(*) FROM occurrences").fetchone()[0]:
            assert monotonic() < deadline, "stalled I/O blocked timer"
            sleep(.01)


def stalled_stdout(root, binary):
    setup(root, binary)
    read, write = os.pipe()
    try:
        os.set_blocking(write, False)
        for size in (4096, 1):
            try:
                while os.write(write, b"x"*size):
                    pass
            except BlockingIOError:
                pass
        os.set_blocking(write, True)
        with subprocess.Popen([root / "broski", "daemon"], cwd=root, env={}, stdin=subprocess.DEVNULL,
                              stdout=write, stderr=subprocess.PIPE) as app:
            try:
                deadline = monotonic() + 5
                while not json.loads((root / "broski.local").read_bytes())["owner"]:
                    assert app.poll() is None and monotonic() < deadline
                    sleep(.01)
                command(root, "status", 0, "Online")
                timer(root)
                with closing(sqlite3.connect(root / "broski.db")) as db:
                    db.execute("DROP TABLE schedules")
                assert app.wait(4) == 2, "database error should stop the daemon"
                assert os.get_blocking(write)
                with daemon(root):
                    command(root, "status", 0, "Online")
            finally:
                app.kill()
                app.wait(3)
    finally:
        os.close(write)
        os.close(read)


def stalled(root, pin):
    with ExitStack() as stack:
        reader = stack.enter_context(connect(root))
        proof(root, reader)
        reader.sendall(status(pin))
        partial = stack.enter_context(connect(root))
        assert line(partial).startswith(b"hello 1 ")
        proof(root, partial)
        partial.sendall(b"status ")
        command(root, "status", 0, "snapshot age:")
        timer(root)
        assert line(reader).startswith(b"hello 1 ")
        assert json.loads(line(reader))["observed_ms"] <= time()*1000
        assert not partial.recv(1)
    with ExitStack() as stack:
        for _ in range(15):
            assert line(stack.enter_context(connect(root))).startswith(b"hello 1 ")
        with connect(root) as extra:
            assert not extra.recv(1)


def fake_server(root, pin):
    path = root / "broski.sock"
    path.unlink()
    with socket.socket(socket.AF_UNIX) as listener, (root / "broski.writer").open() as writer:
        listener.bind(str(path))
        path.chmod(0o600)
        listener.listen()
        listener.settimeout(4)
        inode = path.stat().st_ino
        command(root, "daemon", 2, "already in use")
        assert path.stat().st_ino == inode
        with listener.accept()[0] as client:
            assert not client.recv(1)
        fcntl.flock(writer, fcntl.LOCK_EX)
        with subprocess.Popen([root / "broski", "status"], cwd=root, env={}, stdout=subprocess.PIPE) as app:
            with listener.accept()[0] as client:
                client.settimeout(4)
                client.sendall(status(pin).replace(b"status", b"hello"))
                assert not client.recv(1), "client sent a command to a stale owner"
            assert app.wait(4) == 2
    path.unlink()
    path.write_text("keep")
    command(root, "daemon", 2, "Unsafe")
    assert path.read_text() == "keep"


def exercise(binary):
    with tempfile.TemporaryDirectory() as tmp:
        invocation(Path(tmp) / "tty", binary)
        hot_journal(Path(tmp) / "journal", binary)
        stalled_stdout(Path(tmp) / "stdout", binary)
        a, b = Path(tmp) / "a", Path(tmp) / "b"
        first, second = setup(a, binary), setup(b, binary)
        assert first != second
        mismatch(a, b)
        with daemon(a) as pin, daemon(b) as other:
            assert pin["instance"] == first and other["instance"] == second
            path = a / "broski.sock"
            assert path.stat().st_mode & 0o777 == 0o600
            command(a, "daemon", 2, "Writer busy")
            command(a, "init", 2, "Writer busy")
            command(a, "doctor", 0, "Online")
            with connect(a) as client:
                assert line(client) == status(pin).replace(b"status", b"hello")
                proof(a, client)
                client.sendall(b"sta")
                client.sendall(status(pin)[3:])
                assert abs(time()*1000 - json.loads(line(client))["observed_ms"]) < 3000
            for bad in [status(other), status(pin | {"owner": pin["owner"]+1}), b'{"op":"approve"}\n',
                        b"\xff\n", b"x"*4097, b"status\r\n", b"\n"]:
                assert not exchange(a, bad)
            path.rename(a / "saved")
            (b / "broski.sock").rename(path)
            command(a, "status", 2, "Unverified instance")
            path.rename(b / "broski.sock")
            (a / "saved").rename(path)
            stalled(a, pin)
            command(b, "status", 0, "Online")
        command(a, "status", 1, "Offline")
        marker = a / "broski.local"
        original = marker.read_bytes()
        marker.write_bytes((b / "broski.local").read_bytes())
        command(a, "daemon", 2, "Instance mismatch")
        marker.write_bytes(original)
        with daemon(a) as fresh:
            assert fresh["instance"] == first and fresh["owner"] != pin["owner"]
            assert not exchange(a, status(pin))
            command(a, "status", 0, "Online")
            with closing(sqlite3.connect(a / "broski.db", isolation_level=None)) as db:
                db.execute("UPDATE grants SET enabled=0")
                command(a, "status", 2, "grant unavailable")
        command(a, "init", 2, "grant unavailable")
        command(a, "daemon", 2, "grant unavailable")
        with closing(sqlite3.connect(a / "broski.db")) as db:
            assert db.execute("SELECT enabled FROM grants").fetchall() == [(0,)]
        with daemon(b):
            command(b, "doctor", 0, "Online")
        fake_server(b, other)
        (a / "broski.db").unlink()
        command(a, "doctor", 2, "Missing database")
        command(a, "init", 2, "Missing database")
        assert not (a / "broski.db").exists()


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("requires assertions")
    with tempfile.TemporaryDirectory() as tmp:
        binary = Path(tmp) / "broski"
        if len(sys.argv) == 2:
            binary = Path(sys.argv[1]).resolve()
        else:
            subprocess.run(["blood", "build", "-o", binary], cwd=ROOT, check=True)
        exercise(binary)
    print("PASS installed local setup, status, peer handshake, contention, timer and restart")
