"""Synthetic daemon and provider. Run in a fresh Linux mount/network namespace."""

from contextlib import closing, contextmanager
import fcntl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import itertools
import json
import os
from pathlib import Path
import select
import shutil
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import threading
from time import monotonic

from test import encode, install, launch


class Provider(BaseHTTPRequestHandler):
    held_prompt = None
    initial = threading.Event()
    allow_initial = threading.Event()
    concurrent = threading.Event()
    answer = threading.Event()
    stalled = threading.Event()
    release = threading.Event()
    disconnected = threading.Event()
    submitting = threading.Event()
    refuse = threading.Event()
    admit = threading.Event()
    received = threading.Event()
    requests = []
    errors = []

    def log_message(self, *args):
        pass

    def do_POST(self):
        try:
            self.respond()
        except Exception as exc:
            self.errors.append(repr(exc))
            raise

    def respond(self):
        data = self.rfile.read(int(self.headers["Content-Length"]))
        if self.path in ("/initial", "/admit"):
            if self.path == "/initial":
                if data.decode() == self.held_prompt:
                    self.initial.set()
                    assert self.allow_initial.wait(30)
            elif self.refuse.is_set():
                self.send_error(503)
                return
            elif not self.admit.is_set():
                self.submitting.set()
                assert self.admit.wait(25)
            self.send_response(204)
            self.end_headers()
            return
        assert self.path == "/v1/chat/completions"
        request = json.loads(data)
        assert request["model"] == "fixture"
        assert [tool["function"]["name"] for tool in request["tools"]] == ["record"]
        last = request["messages"][-1]
        text = last["content"]
        self.requests.append(text)
        delta = {"role": "assistant", "content": "done"}
        finish = "stop"
        if text == "concurrent":
            self.concurrent.set()
            assert self.answer.wait(30)
        elif text == "stall":
            self.stalled.set()
            deadline = monotonic() + 15
            while not self.release.is_set():
                if select.select([self.connection], [], [], 0.05)[0]:
                    if not self.connection.recv(1):
                        self.disconnected.set()
                        return
                assert monotonic() < deadline
            delta["content"] = "obsolete"
        elif text == "record":
            finish = "tool_calls"
            delta = {"role": "assistant", "tool_calls": [{
                "index": 0, "type": "function", "id": "call_record",
                "function": {"name": "record", "arguments": "{}"},
            }]}
        elif last["role"] == "tool":
            assert "Proposal received" in str(text)
            self.received.set()
            assert self.release.wait(15)
            return
        else:
            assert text == "finish", last
        chunk = dict(id="response", object="chat.completion.chunk", model="fixture", created=10,
                     choices=[dict(index=0, delta=delta, finish_reason=finish)])
        body = f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n".encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class Pipe:
    def __init__(self, child):
        self.child = child
        self.serial = itertools.count()
        self.buffer = b""

    def send(self, binding, op, **fields):
        frame = dict(binding, op=op, request=f"r{next(self.serial)}", **fields)
        self.child.stdin.write(encode(frame))
        self.child.stdin.flush()
        return frame["request"]

    def read(self, event, request=None, timeout=10):
        deadline = monotonic() + timeout
        while b"\n" not in self.buffer:
            remaining = deadline - monotonic()
            assert remaining > 0 and select.select([self.child.stdout], [], [], remaining)[0], (
                "timeout", event, Provider.requests, Provider.errors)
            data = os.read(self.child.stdout.fileno(), 4096)
            assert data, ("EOF", self.child.stderr.read(), Provider.errors)
            self.buffer += data
        line, self.buffer = self.buffer.split(b"\n", 1)
        reply = json.loads(line)
        assert reply.get("event") == event and reply["v"] == 1, (event, reply)
        assert request is None or reply["request"] == request
        return reply

    def ask(self, binding, op, event, **fields):
        return self.read(event, self.send(binding, op, **fields))

    def prepare(self, name):
        binding = dict(v=1, instance="i", case=name, revision=1, attempt="t", audience="a", evidence=1,
                       provider="synthetic", model="fixture")
        binding["session"] = self.ask(binding, "create", None)["session"]
        binding["prompt"] = self.ask(binding, "prepare", "prepared")["prompt"]
        return binding


@contextmanager
def helper(root, synthetic=True):
    with launch(root, synthetic=synthetic) as child:
        try:
            pipe = Pipe(child)
            yield pipe
            if child.poll() is None:
                out, err = child.communicate(timeout=10)
                assert not pipe.buffer and not out and not err and child.returncode == 0, (pipe.buffer, out, err)
        finally:
            if child.poll() is None:
                child.kill()


def complete(pipe, name):
    binding = pipe.prepare(name)
    request = pipe.send(binding, "dispatch", text="finish")
    pipe.read("accepted", request)
    assert pipe.read("answer", request)["text"] == "done"


def race(root, missing):
    with helper(root) as pipe:
        a = pipe.prepare("A")
        with sqlite3.connect(root / "state/turns.db") as db:
            assert db.execute("SELECT session,prompt,phase FROM turns").fetchone() == (
                a["session"], a["prompt"], "prepared")
        pipe.ask(a, "dispatch", "accepted", text="stall")
        assert Provider.stalled.wait(6), (Provider.requests, Provider.errors)
        complete(pipe, "B")
        assert not Provider.disconnected.is_set()
        for bad in (dict(revision=2), dict(attempt="other"), dict(prompt="foreign")):
            pipe.ask(dict(a, **bad), "stop", "rejected")
        if missing:
            pipe.ask(a, "stop", "stopping")
            pipe.read("interrupt")
            Provider.release.set()
            pipe.read("idle")
            assert not Provider.disconnected.is_set()
            with sqlite3.connect(root / "state/sessions.db") as db:
                assert db.execute(
                    "SELECT 1 FROM session_part WHERE session_id=? AND type='text' AND data LIKE '%obsolete%'",
                    [a["session"]]).fetchone(), "missing late answer"
            assert pipe.ask(a, "status", "status")["phase"] == "idle"
            print("missing interrupt detected: provider sent obsolete answer; no answer escaped")
            return
        Provider.admit.set()
        first = pipe.ask(a, "reserve", "reserved")["input"]
        pipe.ask(a, "steer", "accepted", text="first", input=first)
        Provider.admit.clear()
        second = pipe.ask(a, "reserve", "reserved")["input"]
        pipe.send(a, "steer", text="second", input=second)
        assert Provider.submitting.wait(5)
        started = monotonic()
        stop = pipe.send(a, "stop")
        pipe.read("stopping", stop)
        assert pipe.read("interrupt", stop, timeout=4)["interrupted"]
        assert Provider.disconnected.wait(4), "missing interrupt"
        print(f"provider disconnected in {(monotonic()-started)*1000:.0f} ms during held submission")
        assert pipe.read("cancelled", stop)["input"] == first
        pipe.ask(a, "reserve", "rejected")
        pipe.ask(a, "steer", "rejected", text="obsolete", input=second)
        status = pipe.ask(a, "status", "status")
        assert status["phase"] == "stopping" and status["pending"] == 1
        Provider.admit.set()
        assert pipe.read("cancelled", stop)["input"] == second
        idle = pipe.read("idle", stop)
        assert idle["inbox"] == 0 and idle["remote"] == "unknown"
        pipe.ask(a, "dispatch", "rejected", text="obsolete")
    with helper(root) as pipe:
        assert pipe.ask(a, "status", "status")["phase"] == "idle"
        pipe.ask(a, "dispatch", "rejected", text="obsolete")
        complete(pipe, "C")
    assert Provider.requests == ["stall", "finish", "finish"], Provider.requests


def withheld(root):
    Provider.admit.clear()
    Provider.submitting.clear()
    Provider.stalled.clear()
    Provider.disconnected.clear()
    with helper(root) as pipe:
        a = pipe.prepare("held")
        pipe.ask(a, "dispatch", "accepted", text="stall")
        assert Provider.stalled.wait(6)
        steering = pipe.ask(a, "reserve", "reserved")["input"]
        pipe.send(a, "steer", text="held", input=steering)
        assert Provider.submitting.wait(5)
        stop = pipe.send(a, "stop")
        pipe.read("stopping", stop)
        pipe.read("interrupt", stop)
        assert Provider.disconnected.wait(4)
        pipe.read("unknown", stop, timeout=14)
        status = pipe.ask(a, "status", "status")
        assert status["phase"] == "unknown" and status["pending"] == 1
        Provider.admit.set()
        pipe.ask(a, "stop", "stopping")
        pipe.read("interrupt")
        assert pipe.read("cancelled")["input"] == steering
        pipe.read("idle")
        print("held admission kept cessation unknown until a fresh stop verified clearance")


def initial_after_timeout(root):
    before = len(Provider.requests)
    with helper(root) as pipe:
        a = pipe.prepare("initial")
        Provider.held_prompt = a["prompt"]
        pipe.send(a, "dispatch", text="obsolete")
        assert Provider.initial.wait(5)
        stop = pipe.send(a, "stop")
        pipe.read("stopping", stop)
        pipe.read("interrupt", stop, timeout=4)
        b = pipe.prepare("concurrent")
        other = pipe.send(b, "dispatch", text="concurrent")
        pipe.read("accepted", other)
        assert Provider.concurrent.wait(5)
        stale = {key: value for key, value in a.items() if key != "prompt"}
        for patch in (dict(audience="foreign"), dict(revision=2), dict(attempt="old"),
                      dict(session="ses_missing"), dict(instance="other")):
            pipe.ask(dict(stale, **patch), "prepare", "rejected")
        del stale["session"]
        pipe.ask(stale, "prepare", "rejected")
        pipe.read("unknown", stop, timeout=14)
        status = pipe.ask(a, "status", "status")
        assert status["phase"] == "unknown" and status["pending"] == 1
        Provider.allow_initial.set()
        deadline = monotonic() + 5
        while pipe.ask(a, "status", "status")["pending"]:
            assert monotonic() < deadline
        Provider.answer.set()
        assert pipe.read("answer", other)["text"] == "done"
        complete(pipe, "after-timeout")
        assert Provider.requests[before:] == ["concurrent", "finish"], Provider.requests
        pipe.ask(a, "stop", "stopping")
        pipe.read("interrupt")
        assert pipe.read("cancelled")["input"] == a["prompt"]
        pipe.read("idle")
    assert Provider.requests[before:] == ["concurrent", "finish"], Provider.requests
    print("late initial admission stayed queued through B completion; stale prepares rejected")


def lost_stop(root):
    Provider.stalled.clear()
    Provider.disconnected.clear()
    with helper(root) as pipe:
        a = pipe.prepare("lost")
        pipe.ask(a, "dispatch", "accepted", text="stall")
        assert Provider.stalled.wait(6)
        steering = pipe.ask(a, "reserve", "reserved")["input"]
        pipe.ask(a, "steer", "accepted", text="abandoned", input=steering)
        pipe.child.kill()
        assert pipe.child.wait(timeout=5) == -9
    assert Provider.disconnected.wait(4)
    before = list(Provider.requests)
    with helper(root) as pipe:
        assert pipe.ask(a, "status", "status")["phase"] == "unknown"
        pipe.ask(a, "dispatch", "rejected", text="abandoned")
        pipe.ask(a, "stop", "stopping")
        pipe.read("interrupt")
        assert pipe.read("cancelled")["input"] == steering
        pipe.read("idle")
    assert Provider.requests == before
    print("restart cancelled retained steering without waking the session")


def admission_error(root):
    Provider.stalled.clear()
    Provider.disconnected.clear()
    with helper(root) as pipe:
        a = pipe.prepare("refused")
        pipe.ask(a, "dispatch", "accepted", text="stall")
        assert Provider.stalled.wait(6)
        steering = pipe.ask(a, "reserve", "reserved")["input"]
        Provider.refuse.set()
        pipe.ask(a, "steer", "unknown", text="refused", input=steering)
        Provider.refuse.clear()
        pipe.ask(a, "stop", "stopping")
        pipe.read("interrupt")
        assert Provider.disconnected.wait(4)
        pipe.read("idle")
        assert pipe.ask(a, "status", "status")["phase"] == "idle"
    print("fresh stop verified idle after admission failed")


def drop_reply(pipe):
    assert pipe.buffer or select.select([pipe.child.stdout], [], [], 10)[0]
    pipe.child.kill()
    assert pipe.child.wait(timeout=5) == -9


def lost_replies(root):
    a = dict(v=1, instance="i", case="drop", attempt="one", revision=1, evidence=1, audience="a",
             provider="synthetic", model="fixture")
    before = len(Provider.requests)
    with helper(root) as pipe:
        a["session"] = pipe.ask(a, "create", None)["session"]
        pipe.send(a, "prepare")
        drop_reply(pipe)
    with sqlite3.connect(root / "state/turns.db") as db:
        stored, = db.execute("SELECT prompt FROM turns WHERE session=?", [a["session"]]).fetchone()
        # Reopen the original journal schema with a prepared turn still pending.
        db.execute("ALTER TABLE turns DROP COLUMN answer")
    with helper(root) as pipe:
        assert pipe.ask(dict(a, prompt=stored), "status", "status")["phase"] == "prepared"
        a["prompt"] = pipe.ask(a, "prepare", "prepared")["prompt"]
        assert a["prompt"] == stored
        pipe.ask(a, "dispatch", "accepted", text="finish")
        drop_reply(pipe)
    with helper(root) as pipe:
        status = pipe.ask(a, "status", "status")
        assert status["phase"] == "completed" and status["text"] == "done"
        pipe.ask(a, "dispatch", "rejected", text="finish")
        newer = dict(v=1, instance="i", case="drop", attempt="two", revision=2, evidence=2, audience="a",
                     provider="synthetic", model="fixture")
        newer["session"] = pipe.ask(newer, "create", None)["session"]
        pipe.ask(newer, "prepare", "prepared")
        assert "text" not in pipe.ask(a, "status", "status")
    assert Provider.requests[before:] == ["finish"]
    print("lost prepare and answer recovered across two kills without redispatch")


def receiver_transition(path, prompt, outcome, call):
    with closing(sqlite3.connect(path)) as db, db:
        return db.execute("""UPDATE receiver SET outcome=?,call=? WHERE prompt=? AND outcome='open'
                             RETURNING prompt,call,outcome""", (outcome, call, prompt)).fetchone()


def before_delivery(root):
    receiver = root.parent / "receiver.db"
    with helper(root) as pipe:
        binding = pipe.prepare("journal")
        prompt = binding["prompt"]
        with closing(sqlite3.connect(receiver)) as db, db:
            db.execute("""CREATE TABLE receiver(prompt TEXT PRIMARY KEY,call TEXT,
                          outcome TEXT NOT NULL CHECK(outcome IN ('open','recorded','closed')))""")
            db.executemany("INSERT INTO receiver VALUES(?,NULL,'open')", [(prompt,), ("control",)])
        pipe.ask(binding, "dispatch", "accepted", text="record")
        assert pipe.child.wait(timeout=10) == -9
        assert not pipe.buffer and not pipe.child.stdout.read(), "proposal reached the daemon"
    with closing(sqlite3.connect(root / "state/turns.db")) as db:
        call, phase, receipt = db.execute("SELECT call,phase,receipt FROM turns WHERE session=? AND prompt=?",
                                         (binding["session"], prompt)).fetchone()
        assert call and phase == "running" and receipt is None
    assert Provider.requests == ["record"] and not Provider.received.is_set()
    shutil.copyfile("broski-helper", root / "broski-helper")
    retry = dict(v=1, instance="i", case="journal", revision=2, attempt="next", evidence=2,
                 audience="a", provider="synthetic", model="fixture")
    with helper(root) as pipe:
        status = pipe.ask(binding, "status", "status")
        assert status["phase"] == "unknown" and status["call"] == call and status["receipt"] is None
        pipe.ask(binding, "reconcile", "rejected", call=call, receipt="closed")
        status = pipe.ask(binding, "status", "status")
        assert status["phase"] == "unknown" and status["call"] == call and status["receipt"] is None
        pipe.ask(binding, "dispatch", "rejected", text="record")
        pipe.ask(binding, "stop", "stopping")
        pipe.read("interrupt")
        assert pipe.read("idle")["remote"] == "unknown"
        retry["session"] = pipe.ask(retry, "create", None)["session"]
        pipe.ask(retry, "prepare", "rejected")
        complete(pipe, "unrelated")
    with helper(root) as pipe:
        pipe.ask(retry, "prepare", "rejected")
        status = pipe.ask(binding, "status", "status")
        assert status["phase"] == "idle" and status["receipt"] is None and status["call"] == call
        assert receiver_transition(receiver, "control", "recorded", "prior")
        assert receiver_transition(receiver, "control", "closed", "prior") is None
        proof = receiver_transition(receiver, prompt, "closed", call)
        assert proof == (prompt, call, "closed")
        assert receiver_transition(receiver, prompt, "recorded", call) is None
        pipe.ask(binding, "reconcile", "rejected", call="wrong", receipt="closed")
        pipe.ask(retry, "prepare", "rejected")
        result = pipe.ask(binding, "reconcile", "reconciled", call=proof[1], receipt=proof[2])
        assert (result["call"], result["receipt"]) == proof[1:]
        retry["prompt"] = pipe.ask(retry, "prepare", "prepared")["prompt"]
        request = pipe.send(retry, "dispatch", text="finish")
        pipe.read("accepted", request)
        assert pipe.read("answer", request)["text"] == "done"
    with helper(root) as pipe:
        assert pipe.ask(binding, "status", "status")["receipt"] == "closed"
        pipe.ask(binding, "dispatch", "rejected", text="record")
    with closing(sqlite3.connect(receiver)) as db:
        assert db.execute("SELECT * FROM receiver WHERE prompt=?", (prompt,)).fetchone() == proof
    assert Provider.requests == ["record", "finish", "finish"], Provider.requests
    print("SIGKILL after journal commit: no proposal, held across restart until receiver closed, zero executions")


def recovery(root):
    sink = root.parent / "sink.jsonl"
    unrelated = root / "state/home-ABCDEF"
    unrelated.mkdir()
    with helper(root) as pipe:
        binding = pipe.prepare("D")
        request = pipe.send(binding, "dispatch", text="record")
        pipe.read("accepted", request)
        proposal = pipe.read("proposal", request)
        assert proposal["tool"] == "record" and proposal["prompt"] == binding["prompt"]
        assert Provider.received.wait(6), (Provider.requests, Provider.errors)
        call = proposal["call"]
        with sink.open("xb") as log:
            log.write(encode(dict(prompt=binding["prompt"], call=call, receipt="recorded")))
            log.flush()
            os.fsync(log.fileno())
        home = root / "state" / (root / "state/active-home").read_text().split(":")[0]
        pipe.child.kill()
        assert pipe.child.wait(timeout=5) == -9
    Provider.release.set()
    assert home.is_dir()
    (home / "private").mkdir(exist_ok=True)
    (home / "private/opencode.json").write_text('{"model":"stale/foreign"}')
    (home / "private/plugins").symlink_to("/state/.opencode/plugins")
    with helper(root) as pipe:
        status = pipe.ask(binding, "status", "status")
        assert status["phase"] == "unknown" and status["call"] == call and status["receipt"] is None
        assert not home.exists() and unrelated.is_dir()
        assert (root / "state/.opencode/plugins/state.js").is_file()
        pipe.ask(binding, "dispatch", "rejected", text="record")
        pipe.ask(binding, "stop", "stopping")
        pipe.read("interrupt")
        pipe.read("idle")
        retry = dict(v=1, instance="i", case="D", revision=2, attempt="next", audience="a", evidence=2,
                     provider="synthetic", model="fixture")
        retry["session"] = pipe.ask(retry, "create", None)["session"]
        pipe.ask(retry, "prepare", "rejected")
        complete(pipe, "E")
        evidence = json.loads(sink.read_bytes())
        assert evidence["prompt"] == binding["prompt"] and evidence["call"] == call
        pipe.ask(binding, "reconcile", "rejected", call="wrong", receipt="x")
        pipe.ask(binding, "reconcile", "reconciled", call=call, receipt=evidence["receipt"])
        retry["prompt"] = pipe.ask(retry, "prepare", "prepared")["prompt"]
        request = pipe.send(retry, "dispatch", text="finish")
        pipe.read("accepted", request)
        assert pipe.read("answer", request)["text"] == "done"
    with helper(root) as pipe:
        assert pipe.ask(binding, "status", "status")["receipt"] == "recorded"
        pipe.ask(binding, "reconcile", "rejected", call=call, receipt="recorded")
    assert Provider.requests.count("record") == 1 and len(sink.read_text().splitlines()) == 1
    print("reconciled one external receipt after SIGKILL; no replay")


if __name__ == "__main__":
    if not __debug__ or socket.if_nameindex() != [(1, "lo")]:
        raise SystemExit("requires assertions and unshare -mn")
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        fcntl.ioctl(sock, 0x8914, struct.pack("16sH22x", b"lo", 1))
    with tempfile.TemporaryDirectory() as temp, ThreadingHTTPServer(("127.0.0.1", 18473), Provider) as server:
        root = Path(temp) / "root"
        root.mkdir()
        fault = sys.argv[1] if len(sys.argv) > 1 else None
        assert fault in (None, "missing", "journal")
        install(root, Path(f"controls/{fault}" if fault else "broski-helper"))
        subprocess.run(["mount", "-t", "proc", "proc", root / "proc"], check=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            if fault == "journal":
                before_delivery(root)
            else:
                race(root, fault == "missing")
            if not fault:
                initial_after_timeout(root)
                withheld(root)
                lost_stop(root)
                admission_error(root)
                lost_replies(root)
                recovery(root)
            assert not Provider.errors and not list((root / "tmp").glob("marker-*"))
        finally:
            Provider.allow_initial.set()
            Provider.answer.set()
            Provider.release.set()
            Provider.admit.set()
            server.shutdown()
            subprocess.run(["umount", root / "proc"], check=True)
