"""Installed answer recovery and independent receiver reconciliation."""

from contextlib import closing
import fcntl
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import select
import socket
import sqlite3
import struct
import sys
import threading
from time import monotonic

from run import Provider, daemon, deliver, evidence, installation, process, reset, seal


def lost(root, d, event):
    attempt = d.think(event, "finish")
    turn = d.wait(event, attempt, "running", answer=None)
    deadline = monotonic() + 5
    with closing(sqlite3.connect(f"file:{root}/state/turns.db?mode=ro", uri=True)) as sdk:
        while not sdk.execute("SELECT 1 FROM turns WHERE session=? AND phase='completed' AND answer='done'",
                              (turn["session"],)).fetchone():
            assert monotonic() < deadline
            select.select([], [], [], 0.01)
    return attempt


def retry(root, db):
    with daemon(root, db, "answered") as d:
        current = lost(root, d, 1)
        corrected = lost(root, d, 2)
        d.call("nudge", "queued", 2, corrected, "replace")
        d.crash()
    assert db.execute("SELECT correction FROM turns WHERE attempt=?", (corrected,)).fetchone() == ("replace",)
    with daemon(root, db) as fresh:
        fresh.wait(2, corrected, "idle", answer=None)
        fresh.wait(1, current, "answered", answer="done", owner=d.owner)
        fresh.call("send", "stale", 2, corrected, "finish")
    with daemon(root, db) as retrying:
        retrying.wait(1, current, "answered", answer="done")
        new = retrying.call("approve", "approved", 1, text="finish")["attempt"]
        assert new != current
        retrying.wait(1, current, "answered", answer=None)
        retrying.call("claim", "claimed", 1, new)
        retrying.call("think", "queued", 1, new)
        retrying.wait(1, new, "answered", answer="done")
        retrying.wait(1, current, "answered", answer=None)
    assert Provider.requests == ["finish"] * 3
    print("PASS answers: late correction, normal recovery and replacement at approval")


def steer(root, db, event, correction):
    reset()
    start = len(Provider.requests)
    Provider.concurrent.clear()
    Provider.answer.clear()
    with daemon(root, db) as d:
        attempt = d.think(event, "concurrent")
        assert Provider.concurrent.wait(5)
        d.wait(event, attempt, "running")
        d.call("nudge", "queued", event, attempt, correction)
        d.wait(event, attempt, "running")
        Provider.answer.set()
        if correction == "finish":
            d.wait(event, attempt, "answered", answer="done")
            assert db.execute("SELECT input=answered_input FROM turns WHERE attempt=?", (attempt,)).fetchone() == (1,)
        else:
            d.wait(event, attempt, "idle", answer=None, next="receiver")
            d.call("send", "stale", event, attempt, "concurrent")
            Provider.release.set()
    assert Provider.requests[start:start+2] == ["concurrent", correction], Provider.requests
    with daemon(root, db) as fresh:
        if correction == "finish":
            fresh.wait(event, attempt, "answered", answer="done")
            fresh.stop(event)
            fresh.wait(event, attempt, "idle", answer=None)
        else:
            fresh.call("approve", "stale", event, text="concurrent")
            proof = seal(d, event, attempt)
            fresh.call("absent", "absent", event, attempt, proof)
            fresh.wait(event, attempt, "reconciled", evidence=proof)
    print("PASS answers: applied steering", correction)


def revoke(db):
    for enabled in (0, 1):
        db.execute("UPDATE grants SET enabled=? WHERE binding='first'", (enabled,))


def restored(root, db):
    with daemon(root, db) as d:
        saved = d.think(5, "finish")
        d.wait(5, saved, "answered", answer="done")
    with daemon(root, db, "answered") as other:
        missing = lost(root, other, 6)
        other.crash()
    before = list(Provider.requests)
    revoke(db)
    with daemon(root, db) as fresh:
        fresh.wait(5, saved, "answered", answer=None)
        fresh.wait(6, missing, "idle", answer=None)
        assert db.execute("SELECT answer FROM turns WHERE attempt=?", (missing,)).fetchone() == (None,)
    assert before == Provider.requests
    print("PASS answers: grant restoration before and after saving text")


def upgrade(root, db):
    reset()
    with daemon(root, db) as d:
        old = d.think(7, "finish")
        d.wait(7, old, "answered", answer="done")
        sent = d.think(8, "record")
        d.wait(8, sent, "proposed")
        request = d.call("send", "request", 8, sent, "record")
        pending = d.think(9, "record")
        call = d.wait(9, pending, "proposed")["call"]
        d.crash()
        Provider.release.set()
    before = list(Provider.requests)
    db.execute("ALTER TABLE turns DROP COLUMN generation")
    db.execute("ALTER TABLE turns DROP COLUMN answered_input")
    with closing(sqlite3.connect(root / "state/turns.db")) as sdk:
        sdk.execute("ALTER TABLE turns DROP COLUMN answered_input")
    with daemon(root, db) as fresh:
        fresh.wait(7, old, "answered", answer=None)
        fresh.wait(9, pending, "idle", call=call, next="receiver")
        fresh.call("approve", "stale", 9, text="record")
        fresh.call("send", "stale", 9, pending, "record")
        proof = seal(d, 9, pending)
        fresh.call("absent", "absent", 9, pending, proof)
        fresh.wait(9, pending, "reconciled", evidence=proof)
        fresh.wait(8, sent, "idle", next="receiver")
        fresh.check(8, effect="uncertain", owner=d.owner)
        receipt = evidence(dict(request, kind="inspect"), "recorded")
        fresh.call("confirm", "confirmed", 8, sent, receipt)
        fresh.wait(8, sent, "reconciled", evidence=receipt)
    revoke(db)
    with daemon(root, db) as restarted:
        restarted.check(8, effect="confirmed", evidence=receipt, owner=d.owner)
        restarted.wait(9, pending, "reconciled", evidence=proof)
        restarted.call("send", "stale", 8, sent, "record")
        assert before == Provider.requests
        restarted.wait(10, restarted.think(10, "finish"), "answered", answer="done")
    assert [json.loads(line) for line in (root / "sink").read_bytes().splitlines()] == [request]
    print("PASS answers: legacy text hidden, sent and unsent calls reconciled once")


def exercise(root, db):
    reset()
    with process(root, "--intake", "first") as app:
        for event, text in enumerate(["finish", "finish", "concurrent", "concurrent", "finish",
                                      "finish", "finish", "record", "record", "finish"], 1):
            deliver(app, event, text)
    retry(root, db)
    steer(root, db, 3, "finish")
    steer(root, db, 4, "record")
    restored(root, db)
    upgrade(root, db)
    assert not Provider.errors, Provider.errors


if __name__ == "__main__":
    if not __debug__ or os.getpid() != 1 or socket.if_nameindex() != [(1, "lo")]:
        raise SystemExit("requires assertions and unshare -mnpf --mount-proc")
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        fcntl.ioctl(sock, 0x8914, struct.pack("16sH22x", b"lo", 1))
    with ThreadingHTTPServer(("127.0.0.1", 18473), Provider) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with installation(Path(sys.argv[1]).resolve()) as (root, db):
                exercise(root, db)
        finally:
            Provider.answer.set()
            Provider.release.set()
            server.shutdown()
