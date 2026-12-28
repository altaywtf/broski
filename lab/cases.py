"""Installed synthetic case commands and the socket disconnect orderings from #69."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import json
import os
from pathlib import Path
import select
import socket
import sqlite3
import subprocess
import sys
import tempfile
from time import monotonic, sleep

from local import ROOT, connect, daemon, exchange, line, proof, setup


def command(root, *args, text="", kind="status", code=0):
    proc = subprocess.run(["./broski", *map(str, args)], cwd=root, env={}, input=text.encode(),
                          capture_output=True, timeout=9)
    assert proc.returncode == code, (args, proc)
    if args[0] == "stop" and not code:
        assert proc.stderr == b"Stopping. Waiting for storage.\n"
    else:
        assert not proc.stderr
    reply = json.loads(proc.stdout)
    assert reply["kind"] == kind, reply
    if kind == "status":
        assert reply["case_id"] == args[1] and reply["revision"] == args[2]
        assert reply["observed_ms"] > 0 and reply["age_ms"] >= 0
    return reply


def frame(pin, op, case, revision, event=0, text="", think=False):
    value = dict(v=1, pin=pin, op=op, case_id=case, revision=revision, event=event, think=think, text=text)
    return json.dumps(value, separators=(",", ":")).encode() + b"\n"


def deliveries(root, db, pin):
    for text in (b"", b"\xff", b"x"*2049, b"x"*2048 + b"\nextra", b"\x00", b'"'*2048):
        invalid = subprocess.run(["./broski", "chat", "1", "11"], cwd=root, env={}, input=text,
                                 capture_output=True, timeout=4)
        assert invalid.returncode == 2 and invalid.stdout == b"Invalid case request.\n"
    for op in ("send", "approve", "think", "nudge", "claim", "confirm", "ended", "clock", "schedule"):
        assert not exchange(root, frame(pin, op, 1, 1))
    assert not exchange(root, frame(pin | {"owner": pin["owner"]+1}, "chat", 1, 0, 11, "wrong"))
    command(root, "chat", 1, 11, "--think", text="finish", kind="no_helper", code=2)
    assert not db.execute("SELECT * FROM deliveries").fetchall()
    with connect(root) as a:
        assert line(a).startswith(b"hello 1 ")
        proof(root, a)
        a.sendall(frame(pin, "chat", 1, 0, 11, "first"))
        a.shutdown(socket.SHUT_WR)
        assert select.select([a], [], [], 3)[0]
    assert command(root, "chat", 1, 11, text="first", kind="duplicate")["revision"] == 1
    command(root, "chat", 2, 11, text="first", kind="conflict", code=2)
    command(root, "chat", 1, 11, text="different", kind="conflict", code=2)
    command(root, "chat", 1, 11, "--think", text="first", kind="conflict", code=2)
    command(root, "chat", 2, 12, text="second", kind="queued")
    command(root, "chat", 3, 13, text="third", kind="queued")
    command(root, "chat", 4, 14, text="fourth", kind="queued")
    with ThreadPoolExecutor(2) as pool:
        def correct(event):
            return subprocess.run(["./broski", "correct", "1", "1", str(event)], cwd=root, env={},
                                  input=b"replacement", capture_output=True, timeout=5)
        results = list(pool.map(correct, (21, 22)))
    assert sorted((r.returncode, json.loads(r.stdout)["kind"]) for r in results) == [(0, "queued"), (2, "stale")]
    assert command(root, "status", 1, 1)["superseded"] == 1
    assert command(root, "status", 1, 2)["event"] in (21, 22)
    assert db.execute("SELECT count(*) FROM deliveries").fetchone() == (5,)
    assert not db.execute("SELECT * FROM attempts").fetchall()
    assert db.execute("SELECT count(*) FROM effects WHERE state='proposed'").fetchone() == (4,)
    assert db.execute("""SELECT d.revision,p.binding,p.generation=v.generation FROM deliveries d
        JOIN provenance p USING(run) JOIN grant_versions v USING(binding) WHERE d.case_id=1
        ORDER BY d.revision""").fetchall() == [(1, "terminal", 1), (2, "terminal", 1)]
    assert command(root, "status", 1, 1)["saved"]


@contextmanager
def admitted(root, case, revision=1):
    with subprocess.Popen(["./broski", "stop", str(case), str(revision)], cwd=root, env={},
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE) as app:
        try:
            assert select.select([app.stderr], [], [], 2)[0]
            assert app.stderr.readline() == b"Stopping. Waiting for storage.\n"
            yield app
        finally:
            app.kill()
            app.wait(3)


def sockets(pid):
    if sys.platform != "linux":
        return {}
    return {p.name: os.readlink(p) for p in Path(f"/proc/{pid}/fd").iterdir() if p.is_socket()}


def disconnect(root, db, pin, pid):
    db.execute("BEGIN IMMEDIATE")
    before = sockets(pid)
    with connect(root) as a:
        assert line(a).startswith(b"hello 1 ")
        proof(root, a)
        first = sockets(pid)
        a.sendall(frame(pin, "stop", 1, 2))
        assert json.loads(line(a))["kind"] == "admitted" and not a.recv(1)
    with connect(root) as b:
        assert line(b).startswith(b"hello 1 ")
        proof(root, b)
        if sys.platform == "linux":
            fd, = first.keys() - before.keys()
            assert sockets(pid)[fd] != first[fd]
            print("PASS Linux: same daemon descriptor, different socket inode")
        db.rollback()
        deadline = monotonic() + 1
        while db.execute("SELECT count(*) FROM stops").fetchone() != (2,):
            assert monotonic() < deadline
            sleep(.005)
        b.sendall(frame(pin, "status", 2, 1))
        other = json.loads(line(b))
        assert other["case_id"] == 2 and not other["saved"] and not b.recv(1)
    assert command(root, "status", 1, 1)["saved"]
    assert command(root, "status", 1, 2)["saved"]
    db.execute("BEGIN IMMEDIATE")
    with admitted(root, 3) as app:
        assert app.wait(9) == 2 and app.stdout.read() == b"Stop unconfirmed. Check status.\n"
        waiting = command(root, "status", 3, 1)
        assert waiting["state"] == "waiting_for_storage" and not waiting["saved"]
        assert not command(root, "status", 2, 1)["saved"]
        db.rollback()
        deadline = monotonic() + 2
        while not command(root, "status", 3, 1)["saved"]:
            assert monotonic() < deadline
    assert db.execute("SELECT count(*) FROM stops WHERE ended IS NULL").fetchone() == (3,)


def exercise(binary):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / "cases"
        setup(root, binary)
        with closing(sqlite3.connect(root / "broski.db", isolation_level=None)) as db:
            pid = []
            with daemon(root, pid_out=pid) as pin:
                deliveries(root, db, pin)
                disconnect(root, db, pin, pid[0])
                db.execute("BEGIN IMMEDIATE")
                with admitted(root, 4):
                    assert not command(root, "status", 4, 1)["saved"]
            db.rollback()
            with daemon(root):
                assert not exchange(root, frame(pin, "stop", 4, 1))
                assert not command(root, "status", 4, 1)["saved"]
                assert command(root, "status", 1, 2)["saved"]
                assert command(root, "correct", 2, 1, 31, text="revision", kind="queued")["revision"] == 2
            for restore in (False, True):
                with daemon(root):
                    db.execute("BEGIN IMMEDIATE")
                    db.execute("UPDATE grants SET enabled=0")
                    if restore:
                        db.execute("UPDATE grants SET enabled=1")
                    with admitted(root, 4) as client:
                        db.commit()
                        assert client.wait(3) == 2
                        assert json.loads(client.stdout.read())["kind"] == "denied"
                    command(root, "status", 2, 2, kind="denied", code=2)
                    command(root, "chat", 4, 14, text="fourth", kind="denied", code=2)
                    command(root, "stop", 2, 2, kind="denied", code=2)
                    assert db.execute("SELECT count(*) FROM stops").fetchone() == (4,)
                db.execute("UPDATE grants SET enabled=1")
            assert db.execute("SELECT count(*) FROM deliveries").fetchone() == (6,)
    print("PASS terminal: lost acknowledgement, competing revisions, disconnect, contention, crash and revocation")


def boundary(binary):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / "boundary"
        setup(root, binary)
        with daemon(root) as pin:
            maximum = pin | {"owner": 2**52}
            room = 4097 - len(frame(maximum, "chat", 1, 0, 1))
            text = '"' * (room // 2) + "x" * (room % 2)
            assert len(frame(maximum, "chat", 1, 0, 1, text)) == 4097
            command(root, "chat", 1, 1, text=text, kind="queued")
        with daemon(root):
            command(root, "chat", 1, 1, text=text, kind="duplicate")
        short = pin | {"owner": 1}
        (root / "broski.local").write_text(json.dumps(short, separators=(",", ":")))
        invalid = subprocess.run(["./broski", "chat", "1", "1"], input=(text+"x").encode(),
                                 cwd=root, env={}, capture_output=True, timeout=4)
        assert invalid.returncode == 2 and invalid.stdout == b"Invalid case request.\n"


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
        boundary(binary)
