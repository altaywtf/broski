"""Exercise the installed intake writer with synthetic, operator-bound pipes."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import os
import sqlite3
import threading

from integrated import install
from run import child, clean_exit, exercise_installed, expect, frame, kill


EVENT = dict(source="pipe", account="a", id=90, case_id=1, expected=0,
             deadline=1900000000, text="check '☂' and \"rain\"")


def writer(root, binary, binding="first"):
    return child(root, binary, "--intake", binding)


async def deliver(app, kind, revision=0, **changes):
    event = EVENT | changes
    app.stdin.write(frame(**event))
    await expect(app, kind=kind, id=0 if kind == "invalid" else event["id"], revision=revision)


def records(db):
    rows = db.execute("""
        SELECT source, account, event, case_id, revision, body, principal, audience,
               due, runs.state, action, effects.state
        FROM deliveries JOIN runs USING(run) JOIN effects USING(run)
        WHERE received > 0 ORDER BY run
    """).fetchall()
    for table in ("deliveries", "runs", "effects"):
        if db.execute(f"SELECT count(*) FROM {table}").fetchone() != (len(rows),):
            raise AssertionError(f"partial intake in {table}")
    return rows


def expected(event=90, case=1, revision=1, account="a", source="pipe", due=1900000000):
    return (source, account, event, case, revision, EVENT["text"], "owner", "private",
            due, "pending", "investigate", "proposed")


async def concurrent(app):
    gate = threading.Barrier(100, timeout=10)
    fd = app.stdin.get_extra_info("pipe").fileno()
    line = frame(**EVENT)

    def submit():
        gate.wait()
        if os.write(fd, line) != len(line):
            raise AssertionError("short pipe write")

    os.set_blocking(fd, True)
    try:
        with ThreadPoolExecutor(max_workers=100) as pool:
            loop = asyncio.get_running_loop()
            await asyncio.gather(*(loop.run_in_executor(pool, submit) for _ in range(100)))
    finally:
        os.set_blocking(fd, False)
    await expect(app, kind="queued", id=90, revision=1)
    for _ in range(99):
        await expect(app, kind="duplicate", id=90, revision=1)


async def scope_and_history(root, binary, db):
    async with writer(root, binary) as app:
        await deliver(app, "denied")
        with db:
            db.executemany("INSERT INTO grants VALUES(?,?,?,'owner','private',1)", [
                ("first", "pipe", "a"), ("second", "pipe", "b"), ("third", "other", "a"),
            ])
        await deliver(app, "denied", account="b")
        await deliver(app, "denied", source="other")
        for key in ("principal", "audience", "scope", "binding", "grant", "action"):
            await deliver(app, "invalid", **{key: "owner"})
        for changes in ({"id": 0}, {"deadline": 2**63}, {"expected": 2**63 - 1},
                        {"case_id": 0}, {"text": "\0"}, {"account": "a\0"}):
            await deliver(app, "invalid", **changes)
        app.stdin.write(frame(kind="message", id=1, text="legacy"))
        await expect(app, kind="invalid", id=0, revision=0)
        if records(db):
            raise AssertionError("untrusted frame wrote work")
        await concurrent(app)
        if records(db) != [expected()]:
            raise AssertionError("concurrent redelivery split a run")
        await deliver(app, "queued", 1, id=2, case_id=2)
        await deliver(app, "stale", id=3)
        await deliver(app, "queued", 2, id=3, expected=1, deadline=1900000001)
        with db:
            db.execute("UPDATE grants SET enabled=0 WHERE binding='first'")
        await deliver(app, "denied")
        await deliver(app, "denied", id=4, expected=2)
        await kill(app)
    async with writer(root, binary) as app:
        await deliver(app, "denied")
        with db:
            db.execute("UPDATE grants SET enabled=1 WHERE binding='first'")
        await deliver(app, "duplicate", 1)
        await deliver(app, "duplicate", 2, id=3, expected=1, deadline=1900000001)
        await clean_exit(app)
    for binding, account, source in (("second", "b", "pipe"), ("third", "a", "other")):
        async with writer(root, binary, binding) as app:
            await deliver(app, "queued", 1, account=account, source=source)
            await clean_exit(app)
    if records(db) != [expected(), expected(2, 2), expected(3, revision=2, due=1900000001),
                       expected(account="b"), expected(source="other")]:
        raise AssertionError("source, case or revision mixed across restart")


async def commit_cuts(root, binary, db):
    before = records(db)
    db.executescript("""
        CREATE TABLE fault(id INTEGER REFERENCES runs(run) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER interrupt AFTER INSERT ON effects BEGIN INSERT INTO fault VALUES(-1); END;
    """)
    async with writer(root, binary) as app:
        await deliver(app, "unavailable", id=4, case_id=3)
        if records(db) != before:
            raise AssertionError("failed commit left partial work")
        await clean_exit(app)
    db.execute("DROP TRIGGER interrupt")
    async with writer(root, binary) as app:
        await deliver(app, "queued", 1, id=4, case_id=3)
        app.stdin.write(frame(**(EVENT | dict(id=5, case_id=4))))
        while not db.execute("SELECT 1 FROM deliveries WHERE event=5").fetchone():
            await asyncio.sleep(0.001)
        app.kill()
        await app.wait()
    async with writer(root, binary) as app:
        await deliver(app, "duplicate", 1, id=5, case_id=4)
        await clean_exit(app)
    if records(db) != before + [expected(4, 3), expected(5, 4)]:
        raise AssertionError("ambiguous commit created a second run")


async def run(binary):
    async with asyncio.timeout(20):
        with install(binary) as (root, installed):
            async with writer(root, installed) as app:
                await clean_exit(app)
            with closing(sqlite3.connect(root / "broski.db")) as db:
                await scope_and_history(root, installed, db)
                await commit_cuts(root, installed, db)
    print("PASS intake: 100 concurrent deliveries, grants, revisions, restart, failed commit and lost ack")


if __name__ == "__main__":
    exercise_installed(run)
