"""Installed Linux acceptance. Only the daemon has access to the helper pipes."""

from collections import defaultdict
from contextlib import contextmanager, closing
import fcntl
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import resource
import select
import shutil
import signal
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import threading
from time import monotonic, monotonic_ns, time

HELPER = Path(__file__).resolve().parents[2] / "helper"
sys.path.insert(0, str(HELPER))
from test import encode, enter, install
from turn_test import Provider

BIG = 2**53 + 1
samples = defaultdict(list)
counts = defaultdict(int)
peak = 0
cpu = 0


def child_cpu():
    usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    return usage.ru_utime + usage.ru_stime


def child_ticks():
    times = os.times()
    return times.children_user + times.children_system


def residents():
    rss = {}
    for path in Path("/proc").glob("[0-9]*/statm"):
        pid = int(path.parent.name)
        if pid == 1:
            continue
        try:
            rss[pid] = int(path.read_text().split()[1]) * os.sysconf("SC_PAGE_SIZE")
        except (FileNotFoundError, ProcessLookupError):
            continue
    return rss


def sample(done):
    global peak
    while not done.is_set():
        peak = max(peak, sum(residents().values()))
        done.wait(0.01)


@contextmanager
def measure():
    global cpu
    start = child_cpu()
    baseline = cpu
    ticks = child_ticks()
    done = threading.Event()
    monitor = threading.Thread(target=sample, args=(done,))
    monitor.start()
    try:
        yield
        assert not residents(), "unreaped namespace processes"
    finally:
        done.set()
        monitor.join()
        cpu += child_cpu() - start
    expected = child_ticks() - ticks
    tolerance = 3 / os.sysconf("SC_CLK_TCK")
    assert abs(cpu - baseline - expected) <= tolerance
    if "contender_cpu" in counts:
        assert abs(cpu - baseline + counts.pop("contender_cpu") - expected) > tolerance
        print("negative control: counting contender CPU twice exceeded namespace CPU ticks")


@contextmanager
def recording(root):
    global receiver
    with subprocess.Popen([sys.executable, "-I", Path(__file__).parents[1].resolve() / "receiver.py", "--ledger"],
                          cwd=root, env={}, stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0) as receiver:
        try:
            yield
        finally:
            receiver.stdin.close()
            assert receiver.wait(5) == 0


def evidence(frame, kind):
    receiver.stdin.write(encode(frame))
    proof = read(receiver, kind)
    assert proof["identity"] == [frame[k] for k in ("instance", "owner", "attempt", "id", "revision")]
    return proof["proof"]


def seal(client, event, attempt):
    return evidence(dict(kind="seal", instance=client.instance, owner=client.owner,
                         attempt=attempt, id=event, revision=1), "absent")


def record(name, start):
    samples[name].append((monotonic_ns() - start) / 1e6)


def read(app, kind, timeout=8):
    if not select.select([app.stdout], [], [], timeout)[0]:
        counts["timeouts"] += 1
        raise TimeoutError(kind)
    raw = app.stdout.readline(65537)
    if not raw:
        raise AssertionError((kind, app.poll(), app.stderr.read(512)))
    reply = json.loads(raw)
    if reply["kind"] == "request":
        evidence(reply, "recorded")
    assert reply["kind"] == kind or isinstance(kind, tuple) and reply["kind"] in kind, (kind, reply)
    return reply


def exchange(app, frame, kind):
    start = monotonic_ns()
    counts["requests"] += 1
    data = encode(frame)
    assert len(data) <= 4096 and app.stdin.write(data) == len(data)
    result = read(app, kind)
    assert result["id"] == frame["id"], (result, frame)
    counts["replies"] += 1
    record(frame.get("op", kind), start)
    return result


@contextmanager
def process(root, mode, binding):
    with open(root / "fixture", "wb") as fixture, subprocess.Popen(
        ["/broski", mode, binding], cwd=root, preexec_fn=enter, env={"FIXTURE": "parent-only"},
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        bufsize=0, pass_fds=(fixture.fileno(),),
    ) as app:
        try:
            yield app
            if app.poll() is None:
                app.stdin.close()
                assert app.wait(6) == 0, app.stderr.read(512)
            extra = app.stdout.readlines()
            for line in extra:
                if json.loads(line)["kind"] == "request":
                    evidence(json.loads(line), "recorded")
            assert not extra and not app.stderr.read()
        finally:
            if app.poll() is None:
                app.kill()
                app.wait(4)


@contextmanager
def installation(binary):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        root.chmod(0o755)
        install(root, HELPER / "broski-helper")
        (root / "etc/passwd").write_text("lab:x:65534:65534::/nonexistent:/bin/false\n")
        shutil.copy2(binary, root / "broski")
        for word in subprocess.check_output(["ldd", binary], text=True).split():
            if word.startswith("/"):
                dest = root / word[1:]
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy(word, dest)
        os.chown(root / "ambient", 65534, 65534)
        subprocess.run(["mount", "-t", "proc", "proc", root / "proc"], check=True)
        try:
            with measure(), recording(root):
                with database(root) as db:
                    yield root, db
            assert not list((root / "tmp").glob("marker-*"))
        finally:
            subprocess.run(["umount", root / "proc"], check=True)


@contextmanager
def database(root):
    with process(root, "--intake", "first") as app:
        deliver(app, 1, "finish", kind="denied")
        assert residents().get(app.pid, 0) > 0
    with closing(sqlite3.connect(root / "ambient/broski.db", isolation_level=None)) as db:
        for name, account in [("first", "a"), ("second", "b")]:
            db.execute("INSERT INTO grants VALUES(?,'pipe',?,'owner','private',1)", (name, account))
        for path in (root / "ambient").glob("broski.db-*"):
            os.chown(path, 65534, 65534)
        yield db


def deliver(app, event, text, case=None, expected=0, account="a", kind="queued"):
    return exchange(app, dict(source="pipe", account=account, id=event, case_id=case or event,
                              expected=expected, deadline=1900000000, text=text), kind)


class Client:
    def __init__(self, app, db):
        self.app = app
        self.db = db
        ready = read(app, "ready")
        self.owner = ready["owner"]
        self.instance = ready["instance"]
        self.pid, = db.execute("SELECT pid FROM children WHERE owner=?", (self.owner,)).fetchone()

    def call(self, op, kind, event, attempt=0, text="", revision=1, **patch):
        frame = dict(v=1, op=op, owner=self.owner, id=event, attempt=attempt, revision=revision,
                     text=text, destination="private" if op in ("approve", "send") else "")
        return exchange(self.app, frame | patch, kind)

    def claim(self, event, text, revision=1):
        attempt = self.call("approve", "approved", event, text=text, revision=revision)["attempt"]
        self.call("claim", "claimed", event, attempt, revision=revision)
        return attempt

    def think(self, event, text, revision=1):
        attempt = self.claim(event, text, revision)
        self.call("think", "queued", event, attempt, revision=revision)
        return attempt

    def wait(self, event, attempt, stage, revision=1, **fields):
        deadline = monotonic() + 10
        while True:
            turn = json.loads(self.call("turn", "turn", event, attempt, revision=revision)["text"])
            if turn["stage"] == stage and all(turn[k] == v for k, v in fields.items()):
                return turn
            assert monotonic() < deadline, (stage, turn, Provider.errors, Provider.requests)
            select.select([], [], [], 0.01)

    def check(self, event, revision=1, **fields):
        status = json.loads(self.call("status", "status", event, revision=revision)["text"])
        assert all(status[k] == v for k, v in fields.items()), (fields, status)
        return status

    def stop(self, event, revision=1):
        start = monotonic_ns()
        self.call("stop", "admitted", event, text="cancel", revision=revision)
        saved = read(self.app, "saved")
        assert saved["id"] == event
        record("stop through commit", start)

    def crash(self):
        self.app.kill()
        assert self.app.wait(4) == -signal.SIGKILL
        fd = os.pidfd_open(self.pid)
        try:
            assert select.select([fd], [], [], 6)[0]
            os.waitpid(self.pid, 0)
        finally:
            os.close(fd)


@contextmanager
def daemon(root, db, fault=None, binding="first"):
    src = HELPER / ("controls/" + fault if fault else "broski-helper")
    shutil.copy2(src, root / "broski-helper")
    start = monotonic_ns()
    with process(root, "--pair", binding) as app:
        client = Client(app, db)
        record("daemon ready", start)
        yield client
    if app.returncode == 0:
        outcome, reason = db.execute("SELECT outcome,reason FROM children WHERE owner=?", (client.owner,)).fetchone()
        assert outcome in ("exit:0", "signal:9"), (outcome, reason)
        assert not Path(f"/proc/{client.pid}").exists()


def reset():
    for event in (Provider.stalled, Provider.disconnected, Provider.received, Provider.release):
        event.clear()
    Provider.admit.set()


def conversations(root, db):
    reset()
    start = len(Provider.requests)
    with process(root, "--intake", "first") as app:
        deliver(app, BIG, "stall")
        deliver(app, BIG, "stall", kind="duplicate")
        deliver(app, BIG + 1, "finish")
    with daemon(root, db) as d:
        a = d.think(BIG, "stall")
        assert Provider.stalled.wait(8)
        first = d.wait(BIG, a, "running")
        assert first["session"] and first["prompt"] and first["admitted"]
        assert b"FIXTURE=" not in Path(f"/proc/{d.pid}/environ").read_bytes()
        assert all("fixture" not in os.readlink(p) for p in Path(f"/proc/{d.pid}/fd").iterdir())
        b = d.think(BIG + 1, "finish")
        second = d.wait(BIG + 1, b, "answered", answer="done")
        assert first["session"] != second["session"]
        d.call("turn", "stale", BIG, b)
        d.call("send", "stale", BIG, a, "stall")
        d.call("nudge", "queued", BIG, a, "superseded")
        deadline = monotonic() + 5
        while not db.execute("SELECT input FROM turns WHERE attempt=?", (a,)).fetchone()[0]:
            assert monotonic() < deadline
            select.select([], [], [], 0.01)
        d.wait(BIG, a, "running")
        with process(root, "--intake", "first") as app:
            deliver(app, 3, "finish", BIG, 1)
        d.call("send", "stale", BIG, a, "stall")
        t = monotonic_ns()
        d.stop(3, 2)
        assert Provider.disconnected.wait(4)
        record("provider disconnected", t)
        row = d.wait(BIG, a, "idle")
        assert row["cancelled"] and row["interrupted"] and row["answer"] is None
        d.check(BIG, state="stopping", effect="cancelled", ended=None, superseded=1)
        d.call("ended", "stopped", BIG, text="loopback disconnected")
        d.call("ended", "stopped", 3, text="no dispatch", revision=2)
        d.check(3, 2, state="stopped")
        assert not (root / "sink").exists()
        check_obsolete(db, a)
        db.execute("BEGIN IMMEDIATE")
        try:
            db.execute("UPDATE turns SET answer='obsolete' WHERE attempt=?", (a,))
            try:
                check_obsolete(db, a)
            except AssertionError as exc:
                assert str(exc) == "obsolete answer persisted"
                print("negative control: obsolete answer in stopped attempt detected")
            else:
                raise AssertionError("missed obsolete answer")
        finally:
            db.rollback()
    assert Provider.requests[start:] == ["stall", "finish"]
    print("adjacent large cases: B answered; A corrected, cancelled and disconnected; zero sends")


def check_obsolete(db, attempt):
    answer, = db.execute("SELECT answer FROM turns WHERE attempt=?", (attempt,)).fetchone()
    assert answer is None, "obsolete answer persisted"


def lost_interrupt(root, db):
    reset()
    Provider.submitting.clear()
    Provider.admit.clear()
    start = len(Provider.requests)
    with process(root, "--intake", "first") as app:
        deliver(app, 4, "stall")
    with daemon(root, db, "lost") as d:
        a = d.think(4, "stall")
        assert Provider.stalled.wait(8)
        d.wait(4, a, "running")
        d.call("nudge", "queued", 4, a, "retained")
        assert Provider.submitting.wait(5)
        steering, session = db.execute("SELECT input,session FROM turns WHERE attempt=?", (a,)).fetchone()
        assert steering
        d.stop(4)
        assert Provider.disconnected.wait(4)
        d.check(4, state="stopping", ended=None)
        d.wait(4, a, "stop_sent", interrupted=None, answer=None)
        Provider.admit.set()
        deadline = monotonic() + 5
        with closing(sqlite3.connect(f"file:{root}/state/sessions.db?mode=ro", uri=True)) as sdk:
            while not sdk.execute("SELECT 1 FROM session_inbox WHERE session_id=? AND id=?", (session, steering)).fetchone():
                assert monotonic() < deadline
                select.select([], [], [], 0.01)
        d.crash()
    with daemon(root, db) as restarted:
        assert restarted.owner != d.owner and restarted.instance == d.instance
        restarted.call("reply", "stale", 4, a, "obsolete", owner=d.owner)
        restarted.call("reply", "stale", 4, a, "obsolete")
        row = restarted.wait(4, a, "idle", answer=None)
        assert row["cancelled"] == steering
        restarted.check(4, state="stopping", proof=None, reply=None)
        restarted.call("ended", "stopped", 4, text="provider socket closed")
    assert Provider.requests[start:] == ["stall"]
    print("lost interrupt receipt: restart cleared retained steering, no stale answer or replay")


def effect(root, db):
    reset()
    with process(root, "--intake", "first") as app:
        deliver(app, 5, "record")
        deliver(app, 6, "finish")
    with process(root, "--intake", "second") as app:
        deliver(app, 5, "finish", account="b")
    with daemon(root, db) as d:
        a = d.think(5, "record")
        proposal = d.wait(5, a, "proposed")
        assert proposal["call"] and proposal["proposed"] and Provider.received.wait(5)
        d.call("send", "denied", 5, a, "changed")
        d.call("send", "denied", 5, a, "record", destination="other")
        request = d.call("send", "request", 5, a, "record")
        assert request == dict(v=1, kind="request", id=5, case_id=5, attempt=a, owner=d.owner,
                               instance=d.instance, text="record", destination="private", revision=1)
        d.crash()
        Provider.release.set()
    with daemon(root, db, binding="second") as other:
        other.call("turn", "stale", 5, a)
        other.call("confirm", "stale", 5, a, "wrong account")
        b = other.think(5, "finish")
        result = other.wait(5, b, "answered", answer="done")
        assert result["session"] != proposal["session"]
    with daemon(root, db) as restarted:
        restarted.check(5, effect="uncertain", owner=d.owner, next="receiver", evidence=None, evidence_version=1)
        assert db.execute("SELECT count(*) FROM effects WHERE state='uncertain'").fetchone() == (1,)
        restarted.call("send", "stale", 5, a, "record")
        restarted.call("approve", "stale", 5, text="record")
        restarted.wait(6, restarted.think(6, "finish"), "answered", answer="done")
        assert [json.loads(line) for line in (root / "sink").read_bytes().splitlines()] == [request]
        receipt = evidence(dict(request, kind="inspect"), "recorded")
        restarted.wait(5, a, "idle")
        restarted.call("absent", "stale", 5, a, "no receipt")
        restarted.call("confirm", "confirmed", 5, a, receipt)
        restarted.wait(5, a, "reconciled")
        restarted.check(5, state="completed", effect="confirmed", evidence=receipt, owner=d.owner, next="none")
        restarted.call("confirm", "stale", 5, a, receipt)
        restarted.call("send", "stale", 5, a, "record")
    assert len((root / "sink").read_bytes().splitlines()) == 1
    print("one durable receiver record; same case in second account completed independently; receipt reconciled")


def superseded_proposal(root, db):
    reset()
    before = (root / "sink").read_bytes()
    with process(root, "--intake", "first") as app:
        deliver(app, 30, "record")
    with daemon(root, db) as d:
        a = d.think(30, "record")
        d.wait(30, a, "proposed")
        assert Provider.received.wait(4)
        with process(root, "--intake", "first") as app:
            deliver(app, 31, "finish", 30, 1)
        d.call("send", "stale", 30, a, "record")
        d.stop(31, 2)
        d.wait(30, a, "idle")
        Provider.release.set()
        d.check(30, state="stopping", effect="cancelled", sent=None)
        assert (root / "sink").read_bytes() == before
        d.call("absent", "absent", 30, a, seal(d, 30, a))
        d.wait(30, a, "reconciled")
    print("correction after tool proposal blocked exact approved transport; receiver unchanged")


def undelivered(root, db):
    reset()
    with process(root, "--intake", "first") as app:
        deliver(app, 7, "record")
    before = (root / "sink").read_bytes()
    with daemon(root, db, "undelivered") as d:
        a = d.think(7, "record")
        assert Provider.received.wait(8)
        pending = d.wait(7, a, "running", call=None)
        with closing(sqlite3.connect(f"file:{root}/state/turns.db?mode=ro", uri=True)) as sdk:
            call, = sdk.execute("SELECT call FROM turns WHERE prompt=?", (pending["prompt"],)).fetchone()
            assert call
        d.crash()
        Provider.release.set()
    with daemon(root, db) as fresh:
        fresh.wait(7, a, "idle", call=call, evidence=None, next="receiver")
        fresh.call("approve", "stale", 7, text="record")
        fresh.call("confirm", "stale", 7, a, "missing")
        # The only transport path commits sent before writing the receiver pipe.
        assert db.execute("SELECT owner,sent FROM attempts WHERE attempt=?", (a,)).fetchone() == (d.owner, None)
        assert (root / "sink").read_bytes() == before
        proof = seal(d, 7, a)
        fresh.call("absent", "absent", 7, a, proof)
        fresh.wait(7, a, "reconciled", evidence=proof, next="none")
        fresh.call("absent", "stale", 7, a, proof)
        with process(root, "--intake", "first") as app:
            deliver(app, 8, "finish", 7, 1)
        fresh.wait(8, fresh.think(8, "finish", 2), "answered", 2, answer="done")
    assert (root / "sink").read_bytes() == before
    print("proposal lost before delivery: durable unsent attempt plus independent sink check; reconciled and resumed")


def lost_answer(root, db):
    before = len(Provider.requests)
    with process(root, "--intake", "first") as app:
        deliver(app, 34, "finish")
    with daemon(root, db, "answered") as d:
        a = d.think(34, "finish")
        turn = d.wait(34, a, "running", answer=None)
        deadline = monotonic() + 5
        with closing(sqlite3.connect(f"file:{root}/state/turns.db?mode=ro", uri=True)) as sdk:
            while not sdk.execute("SELECT 1 FROM turns WHERE session=? AND answer='done'", (turn["session"],)).fetchone():
                assert monotonic() < deadline
                select.select([], [], [], 0.01)
        d.crash()
    with process(root, "--intake", "second") as app:
        deliver(app, 34, "finish", account="b")
    with daemon(root, db, binding="second") as other:
        assert not other.call("turn", "stale", 34, a)["text"]
        other.wait(34, other.think(34, "finish"), "answered", answer="done")
        assert db.execute("SELECT stage,answer FROM turns WHERE attempt=?", (a,)).fetchone() == ("running", None)
    with daemon(root, db) as fresh:
        fresh.wait(34, a, "answered", answer="done")
        with process(root, "--intake", "first") as app:
            deliver(app, 35, "finish", 34, 1)
        fresh.wait(34, a, "answered", answer=None)
    assert Provider.requests[before:] == ["finish", "finish"]
    print("B restarted first with no access to A; A recovered its answer without replay; correction hid it")


def stop_timeout(root, db):
    reset()
    Provider.submitting.clear()
    Provider.admit.clear()
    with process(root, "--intake", "first") as app:
        deliver(app, 36, "stall")
    with daemon(root, db) as d:
        a = d.think(36, "stall")
        assert Provider.stalled.wait(8)
        d.wait(36, a, "running")
        d.call("nudge", "queued", 36, a, "held")
        assert Provider.submitting.wait(5)
        d.stop(36)
        assert Provider.disconnected.wait(4)
        deadline = monotonic() + 15
        while not db.execute("SELECT rechecks FROM turns WHERE attempt=?", (a,)).fetchone()[0]:
            assert monotonic() < deadline
            select.select([], [], [], 0.02)
        d.call("ended", "stale", 36, text="premature")
        Provider.admit.set()
        assert d.wait(36, a, "idle")["cancelled"]
        d.call("ended", "stopped", 36, text="closed after timeout")
    print("stop timeout: fresh check cancelled delayed steering and verified idle without restart")


def lost_prepare(root, db):
    before = len(Provider.requests)
    with process(root, "--intake", "first") as app:
        deliver(app, 32, "stall")
    with daemon(root, db, "prepared") as d:
        a = d.think(32, "stall")
        turn = d.wait(32, a, "prepare_sent", prompt=None)
        deadline = monotonic() + 5
        with closing(sqlite3.connect(f"file:{root}/state/turns.db?mode=ro", uri=True)) as sdk:
            while not (row := sdk.execute("SELECT prompt FROM turns WHERE session=?", (turn["session"],)).fetchone()):
                assert monotonic() < deadline
                select.select([], [], [], 0.01)
        d.crash()
    with daemon(root, db) as fresh:
        fresh.wait(32, a, "idle", prompt=row[0], admitted=None)
        with process(root, "--intake", "first") as app:
            deliver(app, 33, "finish", 32, 1)
        fresh.wait(33, fresh.think(33, "finish", 2), "answered", 2, answer="done")
    assert Provider.requests[before:] == ["finish"]
    print("lost prepared reply recovered and cancelled without dispatch; next revision completed")


def orphan(root, db):
    reset()
    with process(root, "--intake", "first") as app:
        deliver(app, 9, "stall")
    with daemon(root, db) as d:
        a = d.think(9, "stall")
        assert Provider.stalled.wait(8)
        d.wait(9, a, "running")
        os.kill(d.pid, signal.SIGSTOP)
        d.app.kill()
        assert d.app.wait(4) == -signal.SIGKILL
        state = root / "state"
        marker = (state / "active-home").read_text()
        home = state / marker.split(":")[0]
        original = home.stat().st_ino
        journal = {p: p.read_bytes() for p in state.glob("turns.db*")}
        try:
            start = child_cpu()
            with process(root, "--pair", "first") as contender:
                read(contender, "unavailable")
                assert contender.wait(6) == 0
            counts["contender_cpu"] = child_cpu() - start
            assert (state / "active-home").read_text() == marker and home.stat().st_ino == original
            assert journal == {p: p.read_bytes() for p in state.glob("turns.db*")}
            assert not Provider.disconnected.is_set()
            rss = residents()
            assert d.pid in rss and rss[d.pid] > 0 and receiver.pid in rss and 1 not in rss
            assert sum(rss.values()) > sum(size for pid, size in rss.items() if pid != d.pid)
            assert db.execute("SELECT idle FROM turns WHERE attempt=?", (a,)).fetchone() == (None,)
        finally:
            os.kill(d.pid, signal.SIGKILL)
            assert os.waitpid(d.pid, 0)[1] == signal.SIGKILL
    assert Provider.disconnected.wait(4)
    with daemon(root, db) as fresh:
        fresh.wait(9, a, "idle")
        assert not home.exists()
        fresh.check(9, ended=None, proof=None)
    print("orphan: replacement denied while live; home and journal intact; recovered after verified exit")


def locked_shutdown(root, db):
    shutil.copy2(HELPER / "controls/split", root / "broski-helper")
    with process(root, "--pair", "first") as app:
        deadline = monotonic() + 5
        while not (root / "state/partial").exists():
            assert monotonic() < deadline
            select.select([], [], [], 0.01)
        db.execute("BEGIN IMMEDIATE")
        try:
            (root / "state/resume").write_text("go")
            assert not select.select([app.stdout], [], [], 0.25)[0]
        finally:
            db.rollback()
        d = Client(app, db)
        db.execute("BEGIN IMMEDIATE")
        try:
            d.app.stdin.close()
            deadline = monotonic() + 5
            while Path(f"/proc/{d.pid}").exists():
                assert monotonic() < deadline
                select.select([], [], [], 0.01)
            assert d.app.poll() is None
            assert db.execute("SELECT ended,outcome,reason FROM children WHERE owner=?", (d.owner,)).fetchone() == (None, None, None)
        finally:
            db.rollback()
        assert d.app.wait(5) == 0
    ended, outcome, reason = db.execute("SELECT ended,outcome,reason FROM children WHERE owner=?", (d.owner,)).fetchone()
    assert ended and (outcome, reason) == ("exit:0", "control")
    print("split ownership frame accepted; startup recovery and atomic exit waited for writer contention")


def backlog(root, db):
    with process(root, "--intake", "first") as app:
        for event in range(40, 73):
            deliver(app, event, "record")
        deliver(app, 73, "finish")
    with daemon(root, db) as d:
        for event in range(40, 73):
            reset()
            a = d.think(event, "record")
            d.wait(event, a, "proposed")
            assert Provider.received.wait(5)
            d.stop(event)
            d.wait(event, a, "idle", next="receiver")
            Provider.release.set()
    pending = "SELECT attempt,call FROM turns WHERE stage='idle' AND call IS NOT NULL AND reconciled IS NULL ORDER BY attempt"
    saved = db.execute(pending).fetchall()
    assert len(saved) == 33
    db.execute("ALTER TABLE turns DROP COLUMN rechecks")
    with daemon(root, db) as fresh:
        assert db.execute(pending).fetchall() == saved
        assert db.execute("SELECT count(*) FROM turns WHERE rechecks=0").fetchone()[0] == 33
        fresh.wait(73, fresh.think(73, "finish"), "answered", answer="done")
    print("upgrade preserved 33 idle proposals awaiting receiver evidence and admitted unrelated work")


def child_exit(d, reason, outcome):
    deadline = monotonic() + 5
    while True:
        row = d.db.execute("SELECT reason,outcome,ended FROM children WHERE owner=? AND pid=?",
                           (d.owner, d.pid)).fetchone()
        if row[2]:
            break
        assert monotonic() < deadline, row
        select.select([], [], [], 0.01)
    assert row[:2] == (reason, outcome), row
    assert not Path(f"/proc/{d.pid}").exists()
    assert d.app.poll() is None, "helper exit closed the original daemon"


def survival(root, db):
    reset()
    with process(root, "--intake", "first") as app:
        deliver(app, 1, "stall")
        deliver(app, 2, "record")
    with daemon(root, db) as d:
        a = d.think(1, "stall")
        assert Provider.stalled.wait(8)
        running = d.wait(1, a, "running")
        b = d.think(2, "record")
        d.wait(2, b, "proposed")
        assert Provider.received.wait(5)
        request = d.call("send", "request", 2, b, "record")
        before = list(Provider.requests)
        os.kill(d.pid, signal.SIGKILL)
        assert Provider.disconnected.wait(4)
        Provider.release.set()
        child_exit(d, "eof", "signal:9")
        d.check(1, owner=d.owner, effect="claimed", saved=None, ended=None)
        d.check(2, effect="uncertain", evidence=None, next="receiver", resolved=None)
        d.call("nudge", "unavailable", 1, a, "late")
        d.stop(1)
        assert d.check(1, state="stopping", effect="cancelled", ended=None, proof=None)["saved"]
        d.call("ended", "stale", 1, text="child reaped")
        d.wait(1, a, "stop", idle=None, interrupted=None)
        with process(root, "--intake", "first") as app:
            deliver(app, 3, "finish")
        c = d.claim(3, "finish")
        d.call("think", "unavailable", 3, c)
        d.call("send", "stale", 3, c, "finish")
        d.check(3, effect="claimed", sent=None)
        d.stop(3)
        assert d.check(3, state="stopping", effect="cancelled")["saved"]
        assert not db.execute("SELECT 1 FROM turns WHERE attempt=?", (c,)).fetchone()
        due = int(time()) - 60
        with process(root, "--intake", "first") as app:
            exchange(app, dict(source="pipe", account="a", id=9, case_id=9, expected=0,
                               deadline=due, text="review"), "queued")
        run = d.check(9, state="pending", refresh=None)["run"]
        d.call("authorize_refresh", "authorized", 9)
        deadline = monotonic() + 5
        while not db.execute("SELECT 1 FROM refreshes WHERE run=? AND result IS NOT NULL", (run,)).fetchone():
            assert monotonic() < deadline, "overdue refresh stalled after helper death"
            select.select([], [], [], 0.01)
        refresh = d.check(9, state="completed", effect="completed", attempt=0, sent=None, next="operator")["refresh"]
        result = refresh["result"]
        assert refresh["authorized_by"] == result["completed_by"] == d.owner
        assert (result["event"], result["revision"], result["due"]) == (9, 1, due)
        assert result["overdue_seconds"] == result["as_of"] - due > 0
        assert set(residents()) == {d.app.pid, receiver.pid}
        assert Provider.requests == before
        assert [json.loads(line) for line in (root / "sink").read_bytes().splitlines()] == [request]
        print("original daemon completed an unrelated overdue refresh after helper death; no inference or receiver call")
    with daemon(root, db) as fresh:
        assert fresh.instance == d.instance and fresh.owner != d.owner
        fresh.wait(1, a, "idle", prompt=running["prompt"], answer=None)
        assert fresh.check(1, state="stopping", ended=None, proof=None)["saved"]
        fresh.check(2, effect="uncertain", owner=d.owner, evidence=None, resolved=None)
        fresh.wait(2, b, "idle", next="receiver")
        assert Provider.requests == before
        assert [json.loads(line) for line in (root / "sink").read_bytes().splitlines()] == [request]
        fresh.call("confirm", "confirmed", 2, b, evidence(dict(request, kind="inspect"), "recorded"))
        fresh.wait(2, b, "reconciled")
    print("SIGKILL: original pipe served status and saved stops; no inference or send fallback; recovered without replay")


def queued_after_death(root, db):
    reset()
    with process(root, "--intake", "first") as app:
        deliver(app, 6, "record")
        deliver(app, 7, "stall")
        deliver(app, 8, "finish")
    with daemon(root, db) as d:
        a = d.think(6, "record")
        d.wait(6, a, "proposed")
        assert Provider.received.wait(5)
        b = d.think(7, "stall")
        assert Provider.stalled.wait(8)
        d.wait(7, b, "running")
        c = d.claim(8, "finish")
        before = (root / "sink").read_bytes()
        frames = [
            ("send", 6, a, "record", "private", "stale"),
            ("think", 8, c, "", "", "unavailable"),
            ("nudge", 7, b, "late", "", "unavailable"),
        ]
        raw = b"".join(encode(dict(v=1, op=op, owner=d.owner, id=event, revision=1, attempt=attempt,
                                   text=text, destination=dest)) for op, event, attempt, text, dest, _ in frames)
        fd = os.pidfd_open(d.pid)
        os.kill(d.app.pid, signal.SIGSTOP)
        try:
            assert os.WIFSTOPPED(os.waitpid(d.app.pid, os.WUNTRACED)[1])
            os.kill(d.pid, signal.SIGKILL)
            assert select.select([fd], [], [], 3)[0]
            assert Provider.disconnected.wait(3)
            assert len(raw) <= 4096 and d.app.stdin.write(raw) == len(raw)
            counts["requests"] += len(frames)
        finally:
            os.kill(d.app.pid, signal.SIGCONT)
            os.close(fd)
            Provider.release.set()
        for _, event, _, _, _, kind in frames:
            assert read(d.app, kind)["id"] == event
            counts["replies"] += 1
        child_exit(d, "eof", "signal:9")
        d.check(6, effect="claimed", sent=None)
        assert (root / "sink").read_bytes() == before
        assert not db.execute("SELECT 1 FROM turns WHERE attempt=?", (c,)).fetchone()
        assert db.execute("SELECT correction FROM turns WHERE attempt=?", (b,)).fetchone() == (None,)
    print("paused daemon: after verified helper death, queued proposed send, think and nudge all rejected")


def busy_death(root, db):
    reset()
    Provider.concurrent.clear()
    Provider.answer.clear()
    with process(root, "--intake", "first") as app:
        deliver(app, 4, "stall")
        deliver(app, 5, "concurrent")
    with daemon(root, db, "buffered") as d:
        a = d.think(4, "stall")
        assert Provider.stalled.wait(8)
        d.wait(4, a, "running")
        b = d.think(5, "concurrent")
        assert Provider.concurrent.wait(5)
        running = d.wait(5, b, "running")
        db.execute("BEGIN IMMEDIATE")
        try:
            d.call("stop", "admitted", 4, text="busy")
            Provider.answer.set()
            marker = root / "state/answered"
            deadline = monotonic() + 3
            while not marker.exists() or not marker.stat().st_size:
                assert monotonic() < deadline
                select.select([], [], [], 0.01)
            assert marker.read_text() == running["prompt"]
            os.kill(d.pid, signal.SIGKILL)
            assert Provider.disconnected.wait(3)
            deadline = monotonic() + 2
            while Path(f"/proc/{d.pid}").exists():
                assert monotonic() < deadline, "helper not reaped under contention"
                select.select([], [], [], 0.01)
            d.call("status", "stopping", 4)
            d.check(5, saved=None)
            d.call("nudge", "unavailable", 5, b, "late")
            d.wait(5, b, "running", answer=None)
            assert not db.execute("SELECT 1 FROM stops JOIN deliveries USING(run) WHERE event=4").fetchone()
        finally:
            db.rollback()
        saved = read(d.app, "saved")
        assert (saved["owner"], saved["id"]) == (d.owner, 4)
        child_exit(d, "eof", "signal:9")
        d.wait(5, b, "answered", answer="done")
        d.wait(4, a, "stop", idle=None, answer=None)
        assert d.check(4, state="stopping", reason="busy", ended=None, proof=None)["saved"]
        d.call("ended", "stale", 4, text="no proof")
    with daemon(root, db) as fresh:
        fresh.wait(4, a, "idle", answer=None)
        fresh.wait(5, b, "answered", answer="done")
        assert fresh.check(4, state="stopping", reason="busy", ended=None)["saved"]
    print("busy stop: reaped under lock, saved A first, recovered B's buffered answer on the original pipe")


def controls(root, db):
    for i, fault in enumerate(("foreign", "missing"), 10):
        reset()
        with process(root, "--intake", "first") as app:
            deliver(app, i, "stall")
        with daemon(root, db, fault) as d:
            a = d.think(i, "stall")
            assert Provider.stalled.wait(8)
            d.wait(i, a, "running", answer=None)
            d.check(i, effect="claimed", evidence=None)
            d.stop(i)
            if fault == "missing":
                deadline = monotonic() + 3
                while not db.execute("SELECT interrupted FROM turns WHERE attempt=?", (a,)).fetchone()[0]:
                    assert monotonic() < deadline
                    select.select([], [], [], 0.01)
                assert not Provider.disconnected.wait(1)
                Provider.release.set()
                print("negative control: SDK interrupt receipt without provider disconnect detected")
            else:
                assert Provider.disconnected.wait(4)
            stopped = d.wait(i, a, "idle", answer=None)
            if fault == "missing":
                with closing(sqlite3.connect(f"file:{root}/state/sessions.db?mode=ro", uri=True)) as sdk:
                    assert sdk.execute("""SELECT 1 FROM session_part WHERE session_id=?
                        AND type='text' AND data LIKE '%obsolete%'""", (stopped["session"],)).fetchone()
                d.check(i, state="stopping", ended=None, proof=None)
    for event, fault in enumerate(("eof", "crlf", "truncated", "oversized"), 12):
        with process(root, "--intake", "first") as app:
            deliver(app, event, "finish")
        with daemon(root, db, fault) as d:
            child_exit(d, fault, "exit:0")
            d.check(event, saved=None)
            d.stop(event)
            assert d.check(event, state="stopping", ended=None, proof=None)["saved"]
    print("foreign reply and forged proof ignored; control survived EOF, CRLF, truncated EOF and oversized output")
    with process(root, "--intake", "first") as app:
        deliver(app, 16, "finish")
    with daemon(root, db, "live") as d:
        deadline = monotonic() + 5
        while not (root / "state/malformed").exists():
            assert monotonic() < deadline
            select.select([], [], [], 0.01)
        start = monotonic_ns()
        d.check(16, saved=None)
        d.stop(16)
        child_exit(d, "crlf", "signal:9")
        record("live malformed through saved stop and reap", start)
        assert monotonic_ns() - start < 1_000_000_000


def backpressure(root, db):
    reset()
    with process(root, "--intake", "first") as app:
        for i in range(100, 142):
            deliver(app, i, "finish")
        deliver(app, 200, "x" * 2049)
        deliver(app, 202, '"' * 1900)
        deliver(app, 201, "finish")
    db.execute("UPDATE deliveries SET revision=? WHERE event=201", (BIG,))
    with daemon(root, db) as d:
        os.kill(d.pid, signal.SIGSTOP)
        with open(f"/proc/{d.pid}/fd/0", "rb", buffering=0) as pipe:
            assert fcntl.fcntl(pipe, fcntl.F_SETPIPE_SZ, 4096) == 4096
        for i, text, revision in [(200, "x" * 2049, 1), (201, "finish", BIG), (202, '"' * 1900, 1)]:
            token = d.claim(i, text, revision)
            d.call("think", "invalid", i, token, revision=revision)
        for i in range(100, 141):
            token = d.claim(i, "finish")
            d.call("think", "queued" if i < 132 else "stale", i, token)
        assert db.execute("SELECT count(*) FROM turns WHERE stage IN ('create','create_sent')").fetchone() == (32,)
        assert 0 < db.execute("SELECT count(*) FROM turns WHERE stage='create_sent'").fetchone()[0] < 32
        db.execute("BEGIN IMMEDIATE")
        try:
            d.call("stop", "admitted", 100, text="busy")
            d.check(101, effect="claimed")
            d.call("think", "stopping", 100, 1)
        finally:
            db.rollback()
        assert read(d.app, "saved")["id"] == 100
        d.check(100, state="stopping", ended=None)
    assert db.execute("SELECT outcome FROM children WHERE owner=?", (d.owner,)).fetchone() == ("signal:9",)
    print("stopped child: bounded work, status and stop responsive, owned PID reaped with SIGKILL")


def revoked(root, db):
    reset()
    with process(root, "--intake", "first") as app:
        deliver(app, 20, "stall")
        deliver(app, 21, "record")
    with process(root, "--intake", "second") as app:
        deliver(app, 20, "finish", account="b")
    with daemon(root, db) as d:
        a = d.think(20, "stall")
        assert Provider.stalled.wait(8)
        d.wait(20, a, "running")
        pending = d.think(21, "record")
        d.wait(21, pending, "proposed")
        assert Provider.received.wait(4)
        d.call("send", "request", 21, pending, "record")
        db.execute("UPDATE grants SET enabled=0 WHERE binding='first'")
        d.call("turn", "denied", 20, a)
        d.call("send", "denied", 20, a, "stall")
        for op in ("reply", "confirm"):
            response = d.call(op, "denied", 21, pending, "late proof")
            assert not response["text"]
        assert not d.call("status", "denied", 21)["text"]
        assert Provider.disconnected.wait(4)
        Provider.release.set()
    with process(root, "--intake", "first") as app:
        deliver(app, 22, "finish", kind="denied")
    with daemon(root, db, binding="second") as other:
        other.wait(20, other.think(20, "finish"), "answered", answer="done")
        other.call("status", "denied", 21)
        assert db.execute("""SELECT state,reply,evidence FROM effects JOIN attempts USING(run)
                            WHERE attempt=?""", (pending,)).fetchone() == ("uncertain", None, None)
    print("revocation interrupted inference, denied late proof, preserved uncertainty and allowed another account")


def fence_cost(db, attempt):
    source = HELPER.parent
    for name in ("intake", "deadlines", "pair"):
        for sql in re.findall(r'r#"(.*?)"#', (source / f"{name}.blood").read_text(), re.S):
            if sql.startswith(("CREATE TEMP TABLE pair_principal ", "CREATE TEMP VIEW ")):
                db.execute(sql)
    body = (source / "child.blood").read_text().split("fn Daemon.accept_reply(", 1)[1]
    lookup = body.split('r#"', 1)[1].split('"#', 1)[0]
    run, = db.execute("SELECT run FROM attempts WHERE attempt=?", (attempt,)).fetchone()

    def steps():
        count = 0

        def step():
            nonlocal count
            count += 1
            return 0

        db.set_progress_handler(step, 1)
        try:
            for op in ("stop", "status"):
                data = json.dumps(dict(request=f"{op}{attempt}", attempt=f"a{attempt}"))
                assert db.execute(lookup, (data,)).fetchone() == (run,)
        finally:
            db.set_progress_handler(None, 0)
        return count

    costs = [steps()]
    for first, last in [(1000, 1999), (2000, 10999)]:
        db.execute("BEGIN IMMEDIATE")
        db.execute("""WITH RECURSIVE ids(i) AS (VALUES(?) UNION ALL SELECT i+1 FROM ids WHERE i<?)
            INSERT INTO deliveries SELECT i,'pipe','a',i,i,1,'finish','owner','private',10 FROM ids""",
                   (first, last))
        db.execute("INSERT INTO runs SELECT run,10,'completed' FROM deliveries WHERE run>=?", (first,))
        db.execute("INSERT INTO effects SELECT run,'investigate','confirmed' FROM runs WHERE run>=?", (first,))
        db.execute("""INSERT INTO attempts(attempt,owner,run,destination,arguments,action,evidence_version,approved,claimed)
            SELECT run,owner,run,'private','finish','investigate',1,10,11 FROM runs CROSS JOIN owners
            WHERE active=1 AND run>=?""", (first,))
        db.execute("""INSERT INTO turns(attempt,scope,stage,session,prompt,updated)
            SELECT run,run,'answered','s'||run,'p'||run,12 FROM runs WHERE run>=?""", (first,))
        db.commit()
        costs.append(steps())
    print("Fence stop + status VM steps (0, 1000, 10000 answered):", costs)
    return costs


def fenced_receipts(root, db):
    reset()
    backlog = [2, *range(100, 164), 1]
    with process(root, "--intake", "first") as app:
        deliver(app, 1, "record")
        for event in backlog[:-1]:
            deliver(app, event, "finish")
    with daemon(root, db) as old:
        a = old.think(1, "record")
        old.wait(1, a, "proposed")
        assert Provider.received.wait(5)
        old.crash()
        Provider.release.set()
    traffic = list(Provider.requests)

    def marker(name):
        path = root / "state" / name
        deadline = monotonic() + 5
        while not path.exists() or not path.stat().st_size:
            assert monotonic() < deadline, name
            select.select([], [], [], 0.005)
        return path.read_text()

    with daemon(root, db, "fenced") as d:
        d.wait(1, a, "idle", next="receiver")
        b = d.think(2, "finish")
        d.wait(2, b, "prepare_sent", prompt=None)
        prompt = marker("prepared")
        proof = seal(old, 1, a)
        d.call("absent", "absent", 1, a, proof)
        d.wait(1, a, "reconcile_sent", evidence=proof)
        db.execute("BEGIN IMMEDIATE")
        try:
            for event in backlog:
                d.call("stop", "admitted", event, text="cancel")
            (root / "state/resume").touch()
            assert marker("replied") == f"r{a}"
            d.call("turn", "stopping", 1, a)
        finally:
            db.rollback()
        for event in backlog:
            assert read(d.app, "saved")["id"] == event
            if event == 140:
                assert not db.execute("SELECT 1 FROM stops JOIN deliveries USING(run) WHERE event=1").fetchone()
                rows = db.execute("""SELECT stage,reconciled IS NOT NULL,prompt,admitted FROM turns
                                     ORDER BY attempt""").fetchall()
                print("Under admitted fence: receipt", rows[0][:2], "prepared cancellation", rows[1][0])
                assert rows[0][:2] == ("reconciled", 1) and rows[1] == ("idle", 0, prompt, None), rows
        d.wait(1, a, "reconciled", evidence=proof)
        d.wait(2, b, "idle", prompt=prompt, admitted=None)
        assert Provider.requests == traffic and not (root / "sink").exists()


def stop_priority(root, db, fault):
    reset()
    initial = [*range(100, 108), 1, *range(108, 156)]
    refill = []
    arrivals = range(156, 284)
    with process(root, "--intake", "first") as app:
        deliver(app, 1, "stall")
        deliver(app, 2, "finish")
        deliver(app, 3, "record")
        if not fault:
            deliver(app, 4, "concurrent")
            initial.append(4)
        for event in initial + list(arrivals):
            if event not in (1, 4):
                deliver(app, event, "finish")
    with daemon(root, db, fault) as d:
        a = d.think(1, "stall")
        assert Provider.stalled.wait(8)
        d.wait(1, a, "running")
        b = d.claim(2, "finish")
        if not fault:
            Provider.concurrent.clear()
            Provider.answer.clear()
            late = d.think(4, "concurrent")
            assert Provider.concurrent.wait(5)
            session = d.wait(4, late, "running")["session"]
            c = d.think(3, "record")
            d.wait(3, c, "proposed")
            assert Provider.received.wait(5)
            costs = fence_cost(db, a)
        traffic = list(Provider.requests)
        saved = []

        def committed(frame):
            saved.append(frame["id"])
            if frame["id"] == 1:
                record("backlog A through commit", start)

        def during(op, kind, event, attempt=0, text=""):
            frame = dict(v=1, owner=d.owner, op=op, id=event, revision=1, attempt=attempt,
                         destination="private" if op == "send" else "", text=text)
            data = encode(frame)
            began = monotonic_ns()
            assert d.app.stdin.write(data) == len(data)
            counts["requests"] += 1
            while True:
                reply = read(d.app, (kind, "saved"))
                if reply["kind"] == "saved":
                    committed(reply)
                    continue
                assert reply["id"] == event
                counts["replies"] += 1
                record("backlog " + op, began)
                return reply

        db.execute("BEGIN IMMEDIATE")
        try:
            for event in initial:
                if event == 1:
                    start = monotonic_ns()
                d.call("stop", "admitted", event, text="cancel")
                if event == 1:
                    record("backlog A admission", start)
            d.call("nudge", "stopping", 1, a, "late")
            if not fault:
                Provider.answer.set()
                deadline = monotonic() + 3
                with closing(sqlite3.connect(f"file:{root}/state/turns.db?mode=ro", uri=True)) as sdk:
                    while not sdk.execute("SELECT 1 FROM turns WHERE session=? AND answer='done'", (session,)).fetchone():
                        assert monotonic() < deadline
                        select.select([], [], [], 0.01)
                d.call("turn", "stopping", 4, late)
            d.check(2, effect="claimed")
            assert not db.execute("SELECT 1 FROM stops").fetchone()
            assert not Provider.disconnected.is_set()
        finally:
            db.rollback()
        committed(read(d.app, "saved"))
        during("think", "queued", 2, b)
        observed = False
        for event in arrivals:
            during("stop", "admitted", event, text="refill")
            refill.append(event)
            if not observed and Provider.disconnected.is_set():
                observed = True
                record("backlog A observed disconnect", start)
            if len(refill) < 16:
                continue
            stage, interrupted = db.execute("SELECT stage,interrupted FROM turns WHERE attempt=?", (a,)).fetchone()
            if (fault == "lost" and observed) or (fault == "missing" and interrupted):
                break
            if not fault and observed and stage == "idle" and interrupted:
                record("backlog A verified idle", start)
                break
        else:
            raise AssertionError(("cancellation failed to progress under continuous admissions", fault, stage, interrupted))
        assert json.loads(during("status", "status", 2)["text"])["sent"] is None
        turn = json.loads(during("turn", "turn", 1, a)["text"])
        assert turn["answer"] is None
        if not fault:
            assert turn["stage"] == "idle" and turn["idle"] and turn["interrupted"]
        elif fault == "missing":
            assert turn["interrupted"] and not observed
        else:
            assert turn["interrupted"] is None and observed
        pending = len(initial + refill) - db.execute("SELECT count(*) FROM stops").fetchone()[0]
        assert pending > 0, "saved cancellation waited for unrelated stops to drain"
        assert 1 in saved and saved == (initial + refill)[:len(saved)], saved
        assert db.execute("SELECT stage,session FROM turns WHERE attempt=?", (b,)).fetchone() == ("create", None)
        if not fault:
            assert db.execute("SELECT answer FROM turns WHERE attempt=?", (late,)).fetchone() == (None,)
            during("send", "busy", 3, c, "record")
        during("stop", "admitted", 2, text="cancel queued work")
        during("send", "stopping", 2, b, "finish")
        while len(saved) < len(initial + refill) + 1:
            committed(read(d.app, "saved"))
        assert saved == initial + refill + [2], saved
        d.wait(2, b, "abandoned", session=None, prompt=None)
        d.check(1, state="stopping", ended=None, proof=None)
        d.check(2, state="stopping", sent=None)
        if not fault:
            d.wait(4, late, "idle", answer=None)
            assert db.execute("SELECT answer FROM turns WHERE attempt=?", (late,)).fetchone() == (None,)
        assert not (root / "sink").exists() and Provider.requests == traffic
        if fault == "lost":
            d.wait(1, a, "stop_sent", interrupted=None, answer=None)
            d.crash()
        else:
            if fault == "missing":
                assert not Provider.disconnected.wait(1)
            Provider.release.set()
            assert d.wait(1, a, "idle", answer=None)["interrupted"]
    if fault == "lost":
        with daemon(root, db) as fresh:
            fresh.wait(1, a, "idle", answer=None)
            fresh.check(1, state="stopping", ended=None, proof=None)
            assert Provider.requests == traffic
    print("stop priority:", fault or "packaged", "pending at observation", pending,
          "FIFO saves; queued B never dispatched; provider disconnected", Provider.disconnected.is_set())
    if not fault:
        return costs


def main(binary):
    if not __debug__ or os.getpid() != 1 or socket.if_nameindex() != [(1, "lo")]:
        raise SystemExit("requires assertions and unshare -mnpf --mount-proc")
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        fcntl.ioctl(sock, 0x8914, struct.pack("16sH22x", b"lo", 1))
    with ThreadingHTTPServer(("127.0.0.1", 18473), Provider) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            for fault in (None, "lost", "missing"):
                with installation(binary) as (root, db):
                    measured = stop_priority(root, db, fault)
                    if not fault:
                        costs = measured
            with installation(binary) as (root, db):
                fenced_receipts(root, db)
            assert max(costs) < 2 * costs[0], costs
            with installation(binary) as (root, db):
                survival(root, db)
                queued_after_death(root, db)
                busy_death(root, db)
            with installation(binary) as (root, db):
                (root / "broski-helper").unlink()
                with process(root, "--pair", "first") as missing:
                    read(missing, "unavailable")
                print("missing helper reported unavailable")
                conversations(root, db)
                lost_interrupt(root, db)
                effect(root, db)
                superseded_proposal(root, db)
                undelivered(root, db)
                lost_prepare(root, db)
                lost_answer(root, db)
                stop_timeout(root, db)
                orphan(root, db)
                controls(root, db)
                revoked(root, db)
            with installation(binary) as (root, db):
                locked_shutdown(root, db)
                backlog(root, db)
                backpressure(root, db)
            assert not Provider.errors, Provider.errors
        except BaseException:
            counts["errors"] += 1
            raise
        finally:
            Provider.answer.set()
            Provider.admit.set()
            Provider.release.set()
            server.shutdown()
            print("Linux namespace excluding PID 1 (daemon, helpers including orphans, intake, receiver):",
                  "sampled peak RSS MiB", round(peak / 2**20, 2), "CPU seconds", round(cpu, 3))
            print({k: counts[k] for k in ("requests", "replies", "timeouts", "errors")})
            for name, data in samples.items():
                print(name, "n", len(data), "p95/max ms", round(sorted(data)[(95*len(data)-1)//100], 3),
                      round(max(data), 3))


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
