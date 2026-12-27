"""Keep a dependent refresh held while the packaged SDK and an independent case progress."""

from contextlib import closing
import fcntl
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import select
import socket
import sqlite3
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


def steering_replies(db, lookup, update):
    attempt, base, session, prompt = db.execute("SELECT attempt,base,session,prompt FROM active_pair").fetchone()
    frame = dict(json.loads(base), request=f"dispatch{attempt}", session=session, prompt=prompt,
                 event="proposal", tool="record", call="held")
    for stage in ("reserve", "reserve_sent", "steer", "steer_sent", "running"):
        db.execute("SAVEPOINT steering")
        db.execute("UPDATE turns SET stage=?,correction='finish' WHERE attempt=?", (stage, attempt))
        for patch in (dict(audience="other"), dict(request=f"steer{attempt}"), {}):
            found, = db.execute(lookup, (json.dumps(frame | patch),)).fetchone()
            assert found == (0 if patch else attempt), (stage, patch, found)
        assert db.execute(update, (str(attempt), json.dumps(frame))).fetchone() == (1,)
        assert db.execute("SELECT stage FROM turns WHERE attempt=?", (attempt,)).fetchone() == ("stop",)
        db.execute("ROLLBACK TO steering")
        db.execute("RELEASE steering")
    print("PASS steering: dispatch proposals require matching scope and stop at every steering stage")
    for stage, event in (("running", "answer"), ("status_sent", "status")):
        db.execute("SAVEPOINT unproven")
        db.execute("UPDATE turns SET stage=? WHERE attempt=?", (stage, attempt))
        missing = dict(event=event, phase="completed", pending=0, text="obsolete")
        assert db.execute(update, (str(attempt), json.dumps(missing))).fetchone() == (1,)
        assert db.execute("SELECT answer FROM turns WHERE attempt=?", (attempt,)).fetchone() == (None,)
        db.execute("ROLLBACK TO unproven")
        db.execute("RELEASE unproven")


def history_cost(db, candidate):
    root = Path(__file__).resolve().parents[2]
    statements = [sql for name in ("intake", "deadlines", "refresh", "pair")
                  for sql in re.findall(r'r#"(.*?)"#', (root / f"{name}.blood").read_text(), re.S)]
    for sql in statements:
        if sql.startswith(("CREATE TEMP VIEW ", "CREATE TEMP TABLE pair_principal ")):
            db.execute(sql)
    page, = [sql for sql in statements if sql.startswith("WITH page AS MATERIALIZED")]
    recover, = [sql for sql in statements if sql.startswith("UPDATE turns SET updated=unixepoch(),rechecks=0")]
    admit, = [sql for sql in statements if sql.startswith("INSERT OR IGNORE INTO turns")]
    reply, = [sql for sql in statements if sql.startswith("SELECT coalesce((SELECT attempt FROM active_pair")]
    update, = [sql for sql in statements if sql.startswith("WITH event AS (SELECT ?2->>'event'")]
    steering_replies(db, reply, update)

    def steps(sql, args=(), expected=()):
        count = 0

        def count_step():
            nonlocal count
            count += 1
            return 0

        for warmup in (True, False):
            db.execute("SAVEPOINT measure")
            if not warmup:
                db.set_progress_handler(count_step, 1)
            try:
                assert tuple(db.execute(sql, args)) == expected
            finally:
                db.set_progress_handler(None, 0)
                db.execute("ROLLBACK TO measure")
                db.execute("RELEASE measure")
        return count

    def measure():
        return (steps(page, ("0", "7258118400"), ((candidate,),)),
                steps(recover), steps(admit, ("99", "99"), ((1,),)),
                steps(reply, ('{"v":1,"request":"dispatch99999","event":"proposal"}',), ((0,),)))

    costs = []
    for first, last in [(68, 99), (100, 1099), (1100, 10099)]:
        db.execute("""WITH RECURSIVE ids(i) AS (VALUES(?) UNION ALL SELECT i+1 FROM ids WHERE i<?)
            INSERT INTO deliveries SELECT i,'pipe','a',i,i,1,'finish','owner','private',10 FROM ids""",
                   (first, last))
        db.execute("INSERT INTO runs SELECT run,10,? FROM deliveries WHERE run>=?",
                   ("pending" if first == 68 else "completed", first))
        db.execute("INSERT INTO effects SELECT run,'investigate',? FROM runs WHERE run>=?",
                   ("claimed" if first == 68 else "confirmed", first))
        db.execute("""INSERT INTO attempts(attempt,owner,run,destination,arguments,action,evidence_version,approved,claimed)
            SELECT run,owner,run,'private','finish','investigate',1,10,11 FROM runs CROSS JOIN owners
            WHERE active=1 AND run>=?""", (first,))
        if first >= 100:
            db.execute("""INSERT INTO turns(attempt,scope,stage,session,prompt,updated)
                SELECT run,run,'answered','s'||run,'p'||run,12 FROM runs WHERE run>=?""", (first,))
        costs.append(measure())
    db.execute("SAVEPOINT unindexed")
    db.execute("DROP INDEX pending_turns")
    db.execute("DROP INDEX active_turns")
    unindexed = measure()
    db.execute("ROLLBACK TO unindexed")
    db.execute("RELEASE unindexed")
    for name, indexed, slow in zip(("selection", "recovery", "admission", "unmatched reply"), zip(*costs), unindexed):
        print(f"Paired {name} VM steps (0, 1000, 10000 answered; unindexed):", indexed, slow)
        assert max(indexed) < 2 * indexed[0] < slow, (name, indexed, slow)

    assert db.execute("SELECT count(*) FROM active_pair").fetchone() == (1,)
    for attempt in range(68, 99):
        assert db.execute(admit, (str(attempt), str(attempt))).fetchall() == [(1,)]
    assert db.execute("SELECT count(*) FROM active_pair").fetchone() == (32,)
    assert not db.execute(admit, ("99", "99")).fetchall()
    db.execute(recover)
    assert db.execute("SELECT count(*) FROM turns WHERE stage='idle' AND call IS NOT NULL").fetchone() == (1,)
    assert db.execute("SELECT count(*) FROM turns WHERE stage='status'").fetchone() == (1,)
    assert db.execute(admit, ("99", "99")).fetchall() == [(1,)]
    print("PASS admission: 32 active, 33rd held until recovery, idle proposal retained")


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
            exchange(app, dict(source="pipe", account="a", id=5, case_id=5,
                               expected=0, deadline=7258118400, text="later"), "queued")
        d.call("authorize_refresh", "authorized", 3, revision=2)
        d.call("authorize_refresh", "authorized", 5)
        d.call("authorize_refresh", "authorized", 4)
        completed(db, 4)
        assert d.check(4, state="completed", next="operator")["refresh"]["result"]["event"] == 4
        assert d.check(3, 2, state="pending", next="receiver")["refresh"]["result"] is None
        d.stop(1)
        d.wait(1, proposal, "idle")
        assert d.check(3, 2, next="receiver")["refresh"]["result"] is None
        candidate = d.check(5, state="pending", next="daemon")["run"]
        with closing(sqlite3.connect(":memory:")) as snapshot:
            db.backup(snapshot)
            history_cost(snapshot, candidate)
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
