"""Installed private terminal, confined helper and loopback-only synthetic provider."""

from contextlib import closing, contextmanager
import fcntl
from http.server import ThreadingHTTPServer
import json
from math import ceil
import os
from pathlib import Path
import select
import shutil
import signal
import socket
import sqlite3
import struct
import subprocess
import sys
import threading
from time import monotonic, monotonic_ns, sleep

from run import Client, Provider, enter, evidence, installation, reset
from storage import probe


def terminal_root():
    enter()
    os.chdir("/other")


def launch(root, *args, text="", pass_fds=()):
    app = subprocess.Popen(["/broski", *map(str, args)], cwd=root, env={}, preexec_fn=terminal_root,
                           stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, pass_fds=pass_fds)
    if text:
        app.stdin.write(text.encode())
    app.stdin.close()
    return app


def invoke(root, *args, text="", kind="status", code=0):
    with launch(root, *args, text=text) as app:
        try:
            assert app.wait(5) == code, (args[0], app.stdout.read(256), app.stderr.read(256))
            assert not app.stderr.read()
            data = app.stdout.read()
        finally:
            app.kill()
    if kind is None:
        return data
    reply = json.loads(data)
    assert reply["kind"] == kind, (args[0], reply["kind"])
    if kind == "status":
        assert reply["case_id"] == args[1] and reply["revision"] == args[2]
    return reply


@contextmanager
def paired(root):
    a, b = socket.socketpair()
    with a, b, launch(root, "daemon", "--synthetic", pass_fds=(a.fileno(), b.fileno())) as app:
        pid = None
        try:
            assert select.select([app.stdout], [], [], 10)[0]
            assert app.stdout.readline() == b"Ready.\n"
            with closing(sqlite3.connect(f"file:{root}/other/broski.db?mode=ro", uri=True)) as db:
                pid, = db.execute("SELECT pid FROM children JOIN owners USING(owner) WHERE active=1").fetchone()
            inherited = {os.readlink(f"/proc/self/fd/{client.fileno()}") for client in (a, b)}
            sockets = {target for target in descriptors(app.pid) if target.startswith("socket:")}
            assert inherited < sockets
            assert sockets.isdisjoint(descriptors(pid))
            yield pid
            assert app.poll() is None
        finally:
            app.kill()
            app.wait(5)
            if pid and Path(f"/proc/{pid}").exists():
                fd = os.pidfd_open(pid)
                try:
                    assert select.select([fd], [], [], 10)[0]
                    os.waitpid(pid, 0)
                finally:
                    os.close(fd)
            assert not app.stderr.read()


def wait_for(root, case, revision, **fields):
    deadline = monotonic() + 8
    while True:
        result = invoke(root, "status", case, revision)
        if all(result[key] == value for key, value in fields.items()):
            return result
        assert monotonic() < deadline, (fields, result["turn"], result["helper"])
        sleep(.01)


def descriptors(pid):
    targets = set()
    for fd in Path(f"/proc/{pid}/fd").iterdir():
        try:
            targets.add(os.readlink(fd))
        except FileNotFoundError:
            continue
    return targets


def boundary(root, pid, binary):
    assert all(os.readlink(f"/proc/{pid}/fd/{n}").startswith("pipe:") for n in range(3))
    helper = root / "broski-helper"
    saved = root / "installed-helper"
    helper.rename(saved)
    try:
        shutil.copy2(binary, helper)
        assert probe(root, "/broski-launcher") == {"terminal": "denied"}
        assert probe(root, "/broski-helper") == {"terminal": "allowed"}
    finally:
        saved.replace(helper)
    print("PASS terminal authorization: confined helper denied, unrestricted control accepted")


def stop(root, case, revision, db=None):
    started = monotonic_ns()
    with launch(root, "stop", case, revision) as app:
        try:
            assert select.select([app.stderr], [], [], 3)[0]
            assert app.stderr.readline() == b"Stopping. Waiting for storage.\n"
            admitted = monotonic_ns() - started
            if db:
                try:
                    waiting = invoke(root, "status", case, revision)
                    assert not waiting["saved"] and waiting["state"] == "waiting_for_storage"
                    assert not waiting["answer"]
                    assert invoke(root, "status", 2, 1)["answer"] == "done"
                finally:
                    db.rollback()
            assert app.wait(7) == 0
            result = json.loads(app.stdout.read())
            assert result["case_id"] == case and result["revision"] == revision
            assert result["saved"] and result["remote"] == "unknown"
            return admitted, monotonic_ns() - started
        finally:
            app.kill()


def exercise(root, binary):
    reset()
    invoke(root, "init", kind=None)
    with paired(root) as pid:
        boundary(root, pid, binary)
        invoke(root, "chat", 1, 11, "--think", text="stall", kind="queued")
        assert Provider.stalled.wait(8)
        invoke(root, "chat", 1, 11, "--think", text="stall", kind="duplicate")
        invoke(root, "chat", 2, 12, "--think", text="finish", kind="queued")
        wait_for(root, 2, 1, answer="done")
        assert invoke(root, "status", 1, 1)["turn"] == "running"
        for case, event, stage, answer in [(1, 13, "running", ""), (2, 15, "answered", "done")]:
            invoke(root, "correct", case, 1, event, "--think", text='"' * 1900, kind="invalid", code=2)
            old = invoke(root, "status", case, 1)
            assert old["turn"] == stage and old["answer"] == answer
            assert not old["saved"] and not old["superseded"]
            invoke(root, "status", case, 2, kind="missing", code=2)
        assert not Provider.disconnected.is_set()
        os.kill(pid, signal.SIGSTOP)
        try:
            invoke(root, "correct", 1, 1, 13, "--think", text="finish", kind="queued")
            invoke(root, "correct", 1, 1, 13, "--think", text="finish", kind="duplicate")
            invoke(root, "correct", 1, 1, 13, text="finish", kind="conflict", code=2)
            assert invoke(root, "status", 1, 1)["saved"]
            assert invoke(root, "status", 1, 2)["turn"] == "waiting"
            assert invoke(root, "status", 2, 1)["answer"] == "done"
        finally:
            os.kill(pid, signal.SIGCONT)
        invoke(root, "correct", 1, 1, 14, text="replace", kind="stale", code=2)
        assert invoke(root, "status", 1, 1)["superseded"]
        with closing(sqlite3.connect(root / "other/broski.db", isolation_level=None)) as db:
            assert Provider.disconnected.wait(5)
            wait_for(root, 1, 1, turn="idle", idle=1, answer="", remote="unknown")
            wait_for(root, 1, 2, answer="done", remote="unknown")
            assert db.execute("""SELECT count(DISTINCT session) FROM turns JOIN attempts USING(attempt)
                JOIN deliveries USING(run) WHERE case_id=1""").fetchone() == (2,)
            assert db.execute("SELECT interrupted IS NOT NULL FROM turns ORDER BY attempt LIMIT 1").fetchone() == (1,)
            invoke(root, "chat", 4, 17, text="fixture", kind="queued")
            db.execute("BEGIN IMMEDIATE")
            stop(root, 4, 1, db)
            assert db.execute("SELECT count(*) FROM attempts WHERE sent IS NOT NULL").fetchone() == (0,)
            assert db.execute("SELECT count(*) FROM stops WHERE ended IS NULL").fetchone() == (2,)
    assert Provider.requests == ["stall", "finish", "finish"]
    with paired(root) as pid:
        wait_for(root, 1, 1, turn="idle", idle=1, answer="", remote="unknown")
        wait_for(root, 1, 2, answer="done")
        invoke(root, "correct", 1, 1, 13, "--think", text="finish", kind="duplicate")
        invoke(root, "correct", 1, 1, 13, text="finish", kind="conflict", code=2)
        wait_for(root, 2, 1, answer="done")
        invoke(root, "correct", 2, 1, 15, "--think", text="finish", kind="queued")
        wait_for(root, 2, 2, answer="done")
        assert not invoke(root, "status", 2, 1)["answer"]
        os.kill(pid, signal.SIGKILL)
        wait_for(root, 2, 2, helper="lost")
        invoke(root, "chat", 3, 16, "--think", text="finish", kind="no_helper", code=2)
        invoke(root, "chat", 3, 16, text="offline", kind="queued")
        stop(root, 3, 1)
        with closing(sqlite3.connect(root / "other/broski.db", isolation_level=None)) as db:
            db.execute("UPDATE grants SET enabled=0")
            db.execute("UPDATE grants SET enabled=1")
            invoke(root, "status", 2, 2, kind="denied", code=2)
    with paired(root):
        assert not invoke(root, "status", 2, 2)["answer"]
    assert Provider.requests == ["stall", "finish", "finish", "finish"] and not Provider.errors
    assert not (root / "sink").exists()
    print("PASS installed terminal: stalled turn, correction, stop, restart, helper exit and revocation")


@contextmanager
def operator(root, db):
    with subprocess.Popen(["/broski", "--pair", "terminal"], cwd=root, env={}, preexec_fn=terminal_root,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0) as app:
        try:
            yield Client(app, db)
            app.stdin.close()
            assert app.wait(6) == 0 and not app.stderr.read()
        finally:
            app.kill()


def proposals(root):
    reset()
    invoke(root, "init", kind=None)
    with paired(root):
        invoke(root, "chat", 5, 51, "--think", text="record", kind="queued")
        wait_for(root, 5, 1, turn="proposed")
        assert Provider.received.wait(5)
        invoke(root, "correct", 5, 1, 52, "--think", text="finish", kind="queued")
        wait_for(root, 5, 1, turn="idle", receiver="proposal", remote="unknown")
        Provider.release.set()
        wait_for(root, 5, 2, turn="waiting", receiver="proposal")
    with closing(sqlite3.connect(f"file:{root}/other/broski.db?mode=ro", uri=True, isolation_level=None)) as db:
        owner, attempt, instance, sent = db.execute(
            "SELECT owner,attempt,instance,sent FROM attempts CROSS JOIN identity").fetchone()
        assert sent is None and not (root / "sink").exists()
        with operator(root, db) as op:
            op.call("approve", "stale", 52, text="finish", revision=2)
            proof = evidence(dict(kind="seal", instance=instance, owner=owner, attempt=attempt,
                                  id=51, revision=1), "absent")
            op.call("absent", "absent", 51, attempt, proof)
            op.wait(51, attempt, "reconciled")
        with paired(root):
            wait_for(root, 5, 2, turn="expired", receiver="none")
            invoke(root, "correct", 5, 2, 53, "--think", text="finish", kind="queued")
            wait_for(root, 5, 3, answer="done")
            invoke(root, "chat", 6, 61, text="record", kind="queued")
        reset()
        with operator(root, db) as op:
            sent = op.think(61, "record")
            op.wait(61, sent, "proposed")
            assert Provider.received.wait(5)
            request = op.call("send", "request", 61, sent, "record")
            Provider.release.set()
        with paired(root):
            invoke(root, "chat", 6, 61, text="record", kind="duplicate")
            invoke(root, "chat", 6, 61, "--think", text="record", kind="conflict", code=2)
            invoke(root, "correct", 6, 1, 62, text="finish", kind="queued")
            wait_for(root, 6, 1, turn="idle", receiver="unresolved", remote="unknown")
            wait_for(root, 6, 2, receiver="unresolved")
        with operator(root, db) as op:
            op.call("approve", "stale", 62, text="finish", revision=2)
            proof = evidence(dict(request, kind="inspect"), "recorded")
            op.call("confirm", "confirmed", 61, sent, proof)
            op.wait(61, sent, "reconciled", evidence=proof)
        with paired(root):
            wait_for(root, 6, 2, receiver="none", remote="unknown")
            invoke(root, "chat", 6, 61, text="record", kind="duplicate")
            invoke(root, "chat", 6, 61, "--think", text="record", kind="conflict", code=2)
            invoke(root, "correct", 6, 2, 63, "--think", text="finish", kind="queued")
            wait_for(root, 6, 3, answer="done")
            assert db.execute("SELECT evidence FROM attempts WHERE attempt=?", (sent,)).fetchone() == (proof,)
        assert [json.loads(row) for row in (root / "sink").read_bytes().splitlines()] == [request]
        assert not Provider.errors
    print("PASS terminal: idle proposal blocks approval, sealed absence and handed-off receipt survive correction")


class PendingProvider(Provider):
    def respond(self):
        if self.path == "/initial" and not self.initial.is_set():
            self.rfile.read(int(self.headers["Content-Length"]))
            self.initial.set()
            assert self.allow_initial.wait(12)
            self.send_response(204)
            self.end_headers()
            return
        return super().respond()


def pending_input(root):
    reset()
    Provider.initial.clear()
    Provider.allow_initial.clear()
    start = len(Provider.requests)
    invoke(root, "init", kind=None)
    with paired(root), closing(sqlite3.connect(f"file:{root}/other/broski.db?mode=ro", uri=True)) as db:
        try:
            invoke(root, "chat", 7, 71, "--think", text="obsolete", kind="queued")
            assert Provider.initial.wait(6)
            invoke(root, "correct", 7, 1, 72, "--think", text="finish", kind="queued")
            deadline = monotonic() + 5
            while not db.execute("SELECT 1 FROM turns WHERE interrupted IS NOT NULL").fetchone():
                assert monotonic() < deadline
                sleep(.01)
            wait_for(root, 7, 2, turn="waiting", idle=0, remote="unknown")
            assert not Provider.requests[start:]
        finally:
            Provider.allow_initial.set()
        wait_for(root, 7, 1, turn="idle", idle=1, remote="unknown", answer="")
        assert db.execute("SELECT cancelled=prompt FROM turns ORDER BY attempt LIMIT 1").fetchone() == (1,)
        wait_for(root, 7, 2, answer="done")
    assert Provider.requests[start:] == ["finish"] and not Provider.errors
    print("PASS terminal: correction drained late input before replacement; only new intent reached provider")


class WorkloadProvider(Provider):
    def respond(self):
        if self.path != "/v1/chat/completions":
            return super().respond()
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert request["model"] == "fixture" and request["messages"][-1]["content"] == "stall"
        self.requests.append("stall")
        self.stalled.set()
        assert select.select([self.connection], [], [], 360)[0]
        assert not self.connection.recv(1)
        self.disconnected.set()


def p95(samples):
    return round(sorted(samples)[ceil(.95 * len(samples))-1] / 1e6, 3)


def workload(root):
    reset()
    requests = len(Provider.requests)
    invoke(root, "init", kind=None)
    intake, duplicates, status, admission, committed = [], [], [], [], []
    with paired(root):
        for case in range(1, 10001):
            started = monotonic_ns()
            if case == 1:
                invoke(root, "chat", case, case, "--think", text="stall", kind="queued")
            else:
                invoke(root, "chat", case, case, text="fixture", kind="queued")
            intake.append(monotonic_ns() - started)
            if case == 1:
                assert Provider.stalled.wait(8)
        for case in range(2, 102):
            started = monotonic_ns()
            invoke(root, "chat", case, case, text="fixture", kind="duplicate")
            duplicates.append(monotonic_ns() - started)
        for i in range(900):
            started = monotonic_ns()
            invoke(root, "status", 1 if i % 2 else i+2, 1)
            status.append(monotonic_ns() - started)
        for case in range(100, 0, -1):
            if case == 1:
                assert not Provider.disconnected.is_set()
                assert invoke(root, "status", 1, 1)["turn"] == "running"
                start = monotonic_ns()
            elapsed, saved = stop(root, case, 1)
            admission.append(elapsed)
            committed.append(saved)
        assert Provider.disconnected.wait(5)
        disconnected = monotonic_ns() - start
        wait_for(root, 1, 1, turn="idle", idle=1, remote="unknown")
        idle = monotonic_ns() - start
        with closing(sqlite3.connect(f"file:{root}/other/broski.db?mode=ro", uri=True)) as db:
            assert db.execute("SELECT count(*) FROM deliveries").fetchone() == (10000,)
            assert db.execute("SELECT count(*) FROM stops WHERE ended IS NULL").fetchone() == (100,)
            assert db.execute("SELECT count(*) FROM attempts WHERE sent IS NOT NULL").fetchone() == (0,)
    assert not Provider.errors and len(Provider.requests) == requests + 1
    print("Linux x86-64 CI, installed CLI including launch, chroot and stop status reads; one stalled loopback fixture")
    print("p95 ms:", {label: p95(times) for label, times in [
        ("10000 durable intakes", intake), ("100 duplicates", duplicates), ("900 status", status),
        ("100 stop admissions", admission), ("100 through observed commit", committed)]})
    print("Observed from stalled stop, ms: provider disconnect by", round(disconnected/1e6, 3),
          "local idle by", round(idle/1e6, 3), "remote cessation unknown; pending CLI replies 0; failures 0")


if __name__ == "__main__":
    if not __debug__ or os.getpid() != 1 or socket.if_nameindex() != [(1, "lo")]:
        raise SystemExit("requires assertions and unshare -mnpf --mount-proc")
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        fcntl.ioctl(sock, 0x8914, struct.pack("16sH22x", b"lo", 1))
    binary, check = (Path(value).resolve() for value in sys.argv[1:])
    for provider in (Provider, PendingProvider, WorkloadProvider):
        with ThreadingHTTPServer(("127.0.0.1", 18473), provider) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                with installation(binary) as (root, _):
                    if provider is Provider:
                        exercise(root, check)
                    elif provider is PendingProvider:
                        pending_input(root)
                    else:
                        workload(root)
                if provider is Provider:
                    with installation(binary) as (root, _):
                        proposals(root)
            finally:
                Provider.release.set()
                server.shutdown()
