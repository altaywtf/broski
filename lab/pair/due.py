"""Keep a dependent refresh held while the packaged SDK and an independent case progress."""

import fcntl
from http.server import ThreadingHTTPServer
import os
from pathlib import Path
import select
import socket
import struct
import sys
import threading
from time import monotonic, time

from run import Provider, daemon, deliver, exchange, installation, process, reset, seal


def completed(db, event):
    deadline = monotonic() + 5
    while not db.execute("""SELECT 1 FROM refreshes q JOIN deliveries d USING(run)
                            WHERE d.event=? AND q.result IS NOT NULL""", (event,)).fetchone():
        assert monotonic() < deadline, (event, Provider.errors, Provider.requests)
        select.select([], [], [], 0.01)


def exercise(root, db):
    reset()
    with process(root, "--intake", "first") as app:
        deliver(app, 1, "record")
        deliver(app, 2, "stall")
    with daemon(root, db) as d:
        proposal = d.think(1, "record")
        assert d.wait(1, proposal, "proposed")["call"] and Provider.received.wait(5)
        stalled = d.think(2, "stall")
        assert Provider.stalled.wait(5)
        traffic = list(Provider.requests)
        with process(root, "--intake", "first") as app:
            for event, case, revision in [(3, 1, 2), (4, 4, 1)]:
                exchange(app, dict(source="pipe", account="a", id=event, case_id=case,
                                   expected=revision-1, deadline=int(time())-60, text="review"), "queued")
        d.call("authorize_refresh", "authorized", 3, revision=2)
        d.call("authorize_refresh", "authorized", 4)
        completed(db, 4)
        assert d.check(4, state="completed", next="operator")["refresh"]["result"]["event"] == 4
        assert d.check(3, 2, state="pending", next="receiver")["refresh"]["result"] is None
        d.stop(1)
        d.wait(1, proposal, "idle")
        assert d.check(3, 2, next="receiver")["refresh"]["result"] is None
        d.call("absent", "absent", 1, proposal, seal(d, 1, proposal))
        d.wait(1, proposal, "reconciled")
        completed(db, 3)
        assert d.check(3, 2, state="completed", next="operator")["refresh"]["result"]["event"] == 3
        assert Provider.requests == traffic and not Provider.disconnected.is_set()
        assert not (root / "sink").exists()
        d.stop(2)
        assert Provider.disconnected.wait(4)
        d.wait(2, stalled, "idle")
        Provider.release.set()
    assert not Provider.errors, Provider.errors
    print("PASS due: independent refresh during stall; dependent refresh waited for proposal reconciliation")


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
            Provider.release.set()
            server.shutdown()
