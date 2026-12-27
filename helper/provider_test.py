"""Run the packaged helper against two independent synthetic inference sinks."""

from contextlib import ExitStack
import fcntl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import threading

from test import install
from turn_test import helper


class Sink(BaseHTTPRequestHandler):
    traffic = []
    errors = []
    title = threading.Event()
    deny_title = threading.Event()
    quota = None

    def log_message(self, *args):
        pass

    def do_POST(self):
        try:
            self.respond()
        except Exception as exc:
            self.errors.append(repr(exc))
            raise

    def respond(self):
        provider = "synthetic" if self.server.server_port == 18473 else "alternate"
        data = self.rfile.read(int(self.headers["Content-Length"]))
        if self.path == "/initial":
            self.traffic.append((provider, "initial", None))
            self.send_response(204)
            self.end_headers()
            return
        body = json.loads(data)
        kind = self.headers.get("x-broski-synthetic-kind")
        self.traffic.append((provider, kind, body["model"]))
        assert self.path == "/v1/chat/completions"
        assert not self.headers.get("x-broski-synthetic-session")
        assert self.headers.get("Authorization") == f"Bearer fixture-{provider}"
        content = "ready"
        if kind in ("generate", "compaction"):
            if kind == "generate":
                assert "private generation" in str(body["messages"][-1])
                content = "generated response"
            else:
                assert "## Objective" in str(body["messages"][-1])
                content = "## Objective\n- checkpoint saved"
            if kind == Sink.quota:
                self.send_response(429)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"error":{"message":"quota"}}')
                return
        elif kind == "title":
            if self.deny_title.is_set():
                self.send_response(429)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"error":{"message":"quota"}}')
                self.close_connection = True
                self.title.set()
                return
            self.title.set()
        else:
            assert kind == "primary"
            text = body["messages"][-1]["content"]
            if text == "title please":
                assert self.title.wait(6), "no auxiliary request"
            if text in ("quota", "unavailable"):
                self.send_response(429 if text == "quota" else 404)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"error": {"message": text}}).encode())
                return
        message = dict(role="assistant", content=content)
        if body.get("stream"):
            chunk = dict(id="reply", object="chat.completion.chunk", model=body["model"], created=10,
                         choices=[dict(index=0, delta=message, finish_reason="stop")])
            result = f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n".encode()
            mime = "text/event-stream"
        else:
            assert kind == "generate"
            result = json.dumps(dict(id="reply", object="chat.completion", model=body["model"], created=10,
                                     choices=[dict(index=0, message=message, finish_reason="stop")])).encode()
            mime = "application/json"
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(result)))
        self.end_headers()
        self.wfile.write(result)


def binding(name):
    return dict(v=1, instance="i", case=name, revision=1, attempt="t", audience="a", evidence=1)


def prepare(pipe, name, provider="synthetic", model="fixture", title=False):
    frame = dict(binding(name), provider=provider, model=model)
    frame["session"] = pipe.ask(frame, "create", None, autoTitle=title)["session"]
    frame["prompt"] = pipe.ask(frame, "prepare", "prepared")["prompt"]
    return frame


def answer(pipe, frame, text):
    request = pipe.send(frame, "dispatch", text=text)
    pipe.read("accepted", request)
    assert pipe.read("answer", request)["text"] == "ready"


def check(start, frame, kinds):
    actual = Sink.traffic[start:]
    expected = [(frame["provider"], kind, frame["model"] if kind != "initial" else None) for kind in kinds]
    assert not Sink.errors, Sink.errors
    assert sorted(actual) == sorted(expected), ("unauthorized or missing request", expected, actual)


def drift(root):
    with helper(root) as pipe:
        frame = prepare(pipe, "drift")
        request = pipe.send(frame, "dispatch", text="wrong wire model")
        pipe.read("accepted", request)
        pipe.read("unknown", request)
    check(0, frame, ["initial"])
    print("transport blocked changed wire model before inference")


def misroute(root):
    with helper(root) as pipe:
        frame = prepare(pipe, "fault", title=True)
        answer(pipe, frame, "title please")
    assert ("alternate", "title", "fixture") in Sink.traffic
    try:
        check(0, frame, ["initial", "primary", "title"])
    except AssertionError as exc:
        assert exc.args[0][0] == "unauthorized or missing request", exc
        print("control caught an auxiliary request sent to the alternate provider")
        return
    raise AssertionError("missed misrouted title")


def auxiliary(root):
    for kind in ("compaction", "generate"):
        for provider, model, mode in [
            ("synthetic", "mini", "success"), ("alternate", "fixture", "success"),
            ("synthetic", "fixture", "quota"), ("synthetic", "fixture", "drift"),
        ]:
            start = len(Sink.traffic)
            Sink.quota = kind if mode == "quota" else None
            with helper(root) as pipe:
                frame = prepare(pipe, f"{kind}-{provider}-{mode}", provider, model)
                request = pipe.send(frame, "dispatch", text=f"{kind}:{mode}")
                pipe.read("accepted", request)
                if mode == "success":
                    assert pipe.read("verified", request)["kind"] == kind
                    assert pipe.read("answer", request)["text"] == "ready"
                else:
                    if mode == "drift":
                        assert pipe.read("injected", request)["kind"] == kind
                    failure = pipe.read("unknown", request, timeout=125 if kind == "generate" else 12)
                    if mode == "quota":
                        assert failure.get("reason") == "quota", failure
                    pipe.ask(frame, "dispatch", "rejected", text="retry")
            check(start, frame, ["initial", "primary"] + ([] if mode == "drift" else [kind]))
            print(kind, mode, "wire:", Sink.traffic[start:])


def exercise(root):
    with helper(root, synthetic=False) as pipe:
        local = binding("local")
        local["session"] = pipe.ask(local, "create", None)["session"]
        pipe.ask(local, "resume", None)
        pipe.ask(local, "prepare", "rejected")
        pipe.ask(dict(local, provider="synthetic", model="fixture", prompt="p"), "dispatch", "rejected", text="local")
    with helper(root) as pipe:
        for invalid in [{}, {"provider": "synthetic"}, {"model": "fixture"},
                        {"provider": "unknown", "model": "fixture"}, {"provider": "synthetic", "model": "absent"}]:
            pipe.ask(dict(binding("invalid"), **invalid), "create", "rejected")
        original = prepare(pipe, "original", title=True)
        changed_model = prepare(pipe, "changed")
        unpinned = prepare(pipe, "old")
    with sqlite3.connect(root / "state/sessions.db") as db:
        db.execute("UPDATE session_v2 SET model=json_set(model,'$.id','mini') WHERE id=?", [changed_model["session"]])
        db.execute("UPDATE session_v2 SET metadata=json_remove(metadata,'$.pin') WHERE id=?", [unpinned["session"]])
    with sqlite3.connect(root / "state/turns.db") as db:
        db.execute("UPDATE turns SET pin=NULL WHERE session=?", [unpinned["session"]])
    with helper(root) as pipe:
        pipe.ask(changed_model, "dispatch", "rejected", text="wrong stored model")
        pipe.ask(unpinned, "dispatch", "rejected", text="old")
        pipe.ask(unpinned, "stop", "stopping")
        pipe.read("interrupt")
        pipe.read("idle")
        for patch in [dict(provider="alternate"), dict(model="mini")]:
            changed = dict(original, **patch)
            pipe.ask(changed, "dispatch", "rejected", text="wrong")
            del changed["prompt"]
            pipe.ask(changed, "resume", "rejected")
            pipe.ask(changed, "prepare", "rejected")
        for key in ["provider", "model"]:
            missing = dict(original)
            del missing[key]
            pipe.ask(missing, "dispatch", "rejected", text="incomplete")
        assert Sink.traffic == [], Sink.traffic
        answer(pipe, original, "title please")
        check(0, original, ["initial", "primary", "title"])
        print("primary and auxiliary title pinned across restart; local and rejected frames sent nothing")
        for provider, model in [("alternate", "fixture"), ("synthetic", "mini")]:
            start = len(Sink.traffic)
            Sink.title.clear()
            chosen = prepare(pipe, provider + model, provider, model, title=True)
            answer(pipe, chosen, "title please")
            check(start, chosen, ["initial", "primary", "title"])
        start = len(Sink.traffic)
        Sink.title.clear()
        Sink.deny_title.set()
        titled = prepare(pipe, "title-quota", title=True)
        answer(pipe, titled, "title please")
        assert pipe.ask(titled, "status", "status")["text"] == "ready"
        check(start, titled, ["initial", "primary", "title"])
        print("title 429 preserved the primary answer without retry or fallback")
        for reason in ["quota", "unavailable"]:
            start = len(Sink.traffic)
            frame = prepare(pipe, reason)
            request = pipe.send(frame, "dispatch", text=reason)
            pipe.read("accepted", request)
            failure = pipe.read("unknown", request)
            assert failure["reason"] == reason, failure
            pipe.ask(frame, "dispatch", "rejected", text="retry")
            pipe.ask(frame, "stop", "stopping")
            pipe.read("interrupt")
            pipe.read("idle")
            check(start, frame, ["initial", "primary"])
            print(f"{reason}: one selected request, zero retries or fallback")
    assert len(Sink.traffic) == 16 and not Sink.errors, (Sink.traffic, Sink.errors)


if __name__ == "__main__":
    if not __debug__ or socket.if_nameindex() != [(1, "lo")]:
        raise SystemExit("requires assertions and unshare -mn")
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        fcntl.ioctl(sock, 0x8914, struct.pack("16sH22x", b"lo", 1))
    with tempfile.TemporaryDirectory() as temp, ExitStack() as stack:
        root = Path(temp) / "root"
        root.mkdir()
        fault = sys.argv[1] if len(sys.argv) > 1 else None
        run = {None: exercise, "misroute": misroute, "drift": drift, "auxiliary": auxiliary}[fault]
        install(root, Path(f"controls/{fault}" if fault else "broski-helper"))
        subprocess.run(["mount", "-t", "proc", "proc", root / "proc"], check=True)
        stack.callback(subprocess.run, ["umount", root / "proc"], check=True)
        for port in (18473, 18474):
            server = stack.enter_context(ThreadingHTTPServer(("127.0.0.1", port), Sink))
            threading.Thread(target=server.serve_forever, daemon=True).start()
            stack.callback(server.shutdown)
        run(root)
