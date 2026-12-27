"""Exercise the installed intake writer with synthetic, operator-bound pipes."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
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
        await deliver(app, "denied")
        await deliver(app, "denied", id=4, case_id=3)
        await clean_exit(app)
    async with writer(root, binary) as app:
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
        app.stdin.write(frame(**EVENT))
        await expect(app, kind="unavailable", id=0, revision=0)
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


async def competing_writers(root, binary, db):
    before = records(db)
    line = frame(**(EVENT | dict(id=6, case_id=5)))
    async with writer(root, binary) as left, writer(root, binary) as right:
        for app in (left, right):
            await deliver(app, "duplicate", 1)
        db.execute("BEGIN IMMEDIATE")
        try:
            await deliver(left, "busy", id=6, case_id=5)
            if records(db) != before:
                raise AssertionError("busy intake changed work")
            for app in (left, right):
                app.stdin.write(line)
            replies = [asyncio.create_task(app.stdout.readline()) for app in (left, right)]
            done, _ = await asyncio.wait(replies, timeout=0.05, return_when=asyncio.FIRST_COMPLETED)
            if done:
                raise AssertionError("intake did not wait for the writer lock")
        finally:
            db.rollback()
        results = list(map(json.loads, await asyncio.gather(*replies)))
        if sorted(results, key=lambda r: r["kind"]) != [
            dict(kind="duplicate", id=6, revision=1), dict(kind="queued", id=6, revision=1),
        ]:
            raise AssertionError(results)
        for app in (left, right):
            await deliver(app, "duplicate", 1, id=6, case_id=5)
            await clean_exit(app)
    if records(db) != before + [expected(6, 5)]:
        raise AssertionError("concurrent processes did not commit exactly one effect")


async def malformed(root, binary):
    async with writer(root, binary) as app:
        app.stdin.write(b"\xff\nnot-json\n")
        for _ in range(2):
            await expect(app, kind="invalid", id=0, revision=0)
        await deliver(app, "duplicate", 1)
        await clean_exit(app)


async def startup_lock(root, binary, db):
    db.execute("BEGIN IMMEDIATE")
    async with writer(root, binary) as app:
        try:
            await deliver(app, "busy")
        finally:
            db.rollback()
        await deliver(app, "duplicate", 1)
        await clean_exit(app)
    db.execute("BEGIN IMMEDIATE")
    async with writer(root, binary) as app:
        try:
            await deliver(app, "busy")
            db.execute("UPDATE grants SET enabled=0 WHERE binding='first'")
            db.execute("UPDATE grants SET enabled=1 WHERE binding='first'")
            db.commit()
        finally:
            db.rollback()
        await deliver(app, "denied")
        await clean_exit(app)


async def grant_lifetime(root, binary, db):
    before = records(db)
    with db:
        db.execute("INSERT INTO grants VALUES('unused','pipe','unused','owner','private',1)")
    for binding, account in (("first", "a"), ("unused", "unused")):
        for mode in ("rename", "replace", "recreate"):
            name = f"{binding}-{mode}"
            async with writer(root, binary, name) as destination:
                await deliver(destination, "denied", account=account)
                with db:
                    if mode == "rename":
                        db.execute("UPDATE grants SET binding=? WHERE binding=?", (name, binding))
                    else:
                        if mode == "recreate":
                            db.execute("DELETE FROM grants WHERE binding=?", (binding,))
                        insert = "INSERT" if mode == "recreate" else "INSERT OR REPLACE"
                        db.execute(f"{insert} INTO grants VALUES(?,'pipe',?,'owner','private',1)", (name, account))
                await deliver(destination, "denied", account=account)
                await deliver(destination, "denied", id=7, case_id=99, account=account)
                await clean_exit(destination)
            async with writer(root, binary, name) as fresh:
                if binding == "first":
                    await deliver(fresh, "duplicate", 1)
                else:
                    await deliver(fresh, "stale", account=account, expected=1)
                with db:
                    db.execute("UPDATE grants SET binding=? WHERE binding=?", (binding, name))
                await deliver(fresh, "denied", account=account)
                await clean_exit(fresh)
    async with writer(root, binary, "unused") as unused:
        await deliver(unused, "invalid", id=0)
        with db:
            db.execute("UPDATE grants SET account='replacement' WHERE binding='unused'")
        await deliver(unused, "denied", account="replacement")
        await clean_exit(unused)
    original = "INSERT INTO grants VALUES('first','pipe','a','owner','private',1)"
    changes = [
        ("UPDATE grants SET enabled=0 WHERE binding='first'",
         "UPDATE grants SET enabled=1 WHERE binding='first'"),
        ("DELETE FROM grants WHERE binding='first'", original),
        (original.replace("INSERT", "INSERT OR REPLACE"),),
        ("UPDATE grants SET principal='new' WHERE binding='first'",
         "UPDATE grants SET principal='owner' WHERE binding='first'"),
        ("UPDATE grants SET audience='public' WHERE binding='first'",
         "UPDATE grants SET audience='private' WHERE binding='first'"),
        ("UPDATE grants SET account='changed' WHERE binding='first'",
         "UPDATE grants SET account='a' WHERE binding='first'"),
        ("UPDATE grants SET source='changed' WHERE binding='first'",
         "UPDATE grants SET source='pipe' WHERE binding='first'"),
        ("UPDATE grants SET binding='renamed' WHERE binding='first'",
         "UPDATE grants SET binding='first' WHERE binding='renamed'"),
    ]
    async with writer(root, binary, "second") as other:
        await deliver(other, "duplicate", 1, account="b")
        db.execute("UPDATE grants SET enabled=0 WHERE binding='second'")
        db.rollback()
        with db:
            db.execute("UPDATE grants SET enabled=1 WHERE binding='second'")
        await deliver(other, "duplicate", 1, account="b")
        for statements in changes:
            async with writer(root, binary) as app:
                await deliver(app, "duplicate", 1)
                for statement in statements:
                    with db:
                        db.execute(statement)
                await deliver(app, "denied")
                await deliver(app, "denied", id=7, case_id=99)
                await deliver(other, "duplicate", 1, account="b")
                await clean_exit(app)
        await clean_exit(other)
    if records(db) != before:
        raise AssertionError("a retired pipe created work")
    async with writer(root, binary) as fresh:
        await deliver(fresh, "duplicate", 1)
        await deliver(fresh, "queued", 1, id=8, case_id=8)
        await clean_exit(fresh)


async def replaced_grant(root, binary, db):
    before = records(db)
    async with writer(root, binary) as app:
        await deliver(app, "duplicate", 1)
        for principal, audience in (("new", "private"), ("owner", "public")):
            with db:
                db.execute("UPDATE grants SET principal=?, audience=? WHERE binding='first'",
                           (principal, audience))
            await deliver(app, "denied")
            await deliver(app, "denied", id=3, expected=1)
            await deliver(app, "denied", id=7, expected=2)
            await deliver(app, "denied", id=7, expected=0)
            await deliver(app, "denied", id=7, case_id=99)
        await clean_exit(app)
    async with writer(root, binary) as app:
        await deliver(app, "denied")
        await clean_exit(app)
    if records(db) != before:
        raise AssertionError("replacement grant changed existing work")


async def run(binary):
    async with asyncio.timeout(20):
        with install(binary) as (root, installed):
            async with writer(root, installed) as app:
                await clean_exit(app)
            with closing(sqlite3.connect(root / "broski.db")) as db:
                await scope_and_history(root, installed, db)
                await commit_cuts(root, installed, db)
                await competing_writers(root, installed, db)
                await malformed(root, installed)
                await startup_lock(root, installed, db)
                await grant_lifetime(root, installed, db)
                await replaced_grant(root, installed, db)
                with db:
                    db.execute("DELETE FROM receipt")
                async with writer(root, installed) as app:
                    for _ in range(2):
                        app.stdin.write(frame(**EVENT))
                        await expect(app, kind="unavailable", id=0, revision=0)
                    await clean_exit(app)
    print("PASS intake: 100 deliveries, two writers, busy recovery, replacement grants, revisions, commit cuts")


if __name__ == "__main__":
    exercise_installed(run)
