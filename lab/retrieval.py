"""Exercise the shipped SQLite reader on synthetic private conversations."""

import asyncio
from contextlib import closing
import json
import sqlite3
from statistics import median
from time import perf_counter_ns

from coordination import deliver, writer
from integrated import install
from run import child, clean_exit, exercise_installed


VISIBLE = ["amber amber report", "indigo report", "plain report", "weekly meeting", "notes"]
QUERY = "amber OR indigo"
MARKER = "cobaltsecret"


def reader(root, binary, binding="first"):
    return child(root, binary, "--retrieve", binding)


async def lookup(app, query, kind="results"):
    app.stdin.write(query.encode() + b"\n")
    line = await asyncio.wait_for(app.stdout.readline(), 5)
    assert line.endswith(b"\n") and len(line) <= 65537
    reply = json.loads(line)
    assert reply["kind"] == kind, reply
    if kind != "results":
        assert reply == {"kind": kind}
    return reply


def ids(reply):
    return [item["event"] for item in reply["matches"]]


def provision(db):
    with db:
        db.executemany("INSERT INTO grants VALUES(?,?,?,?,?,1)", [
            ("first", "pipe", "a", "owner", "A"),
            ("second", "pipe", "b", "owner", "B"),
            ("third", "other", "a", "owner", "A"),
        ])


async def add(root, binary, bodies, first=1, binding="first", account="a", source="pipe"):
    async with writer(root, binary, binding) as app:
        for i, text in enumerate(bodies, first):
            await deliver(app, "queued", 1, source=source, account=account, id=i, case_id=i, text=text)
        await clean_exit(app)


async def ranking(root, binary, db):
    await add(root, binary, VISIBLE)
    async with reader(root, binary) as app:
        baseline = await lookup(app, QUERY)
        assert ids(baseline) == [1, 2] and baseline["constraints"] == []
        assert baseline["matches"][0]["observed"] is None
        assert baseline["matches"][0]["received"] > 0
        assert {k: baseline[k] for k in ("binding", "generation", "source", "account", "audience", "principal")} == {
            "binding": "first", "generation": 1, "source": "pipe", "account": "a",
            "audience": "A", "principal": "owner",
        }
        await add(root, binary, ["amber confidential"] * 50, binding="second", account="b")
        assert await lookup(app, QUERY) == baseline
        await add(root, binary, ["amber confidential"], binding="third", source="other")
        assert await lookup(app, QUERY) == baseline
        with db:
            db.execute("UPDATE grants SET enabled=0 WHERE binding='second'")
        assert await lookup(app, QUERY) == baseline
        await clean_exit(app)
    async with reader(root, binary) as app:
        assert await lookup(app, QUERY) == baseline
    with db:
        db.execute("UPDATE grants SET enabled=1 WHERE binding='second'")
    async with reader(root, binary, "second") as app:
        assert ids(await lookup(app, "confidential")) == []
    await add(root, binary, [f"weekly meeting {MARKER}"], 51, "second", "b")
    async with reader(root, binary, "second") as other, reader(root, binary) as app:
        assert ids(await lookup(other, MARKER)) == [51]
        assert ids(await lookup(app, MARKER)) == []
        assert ids(await lookup(app, "weekly meeting")) == [4]
        async with writer(root, binary, "second") as intake:
            await deliver(intake, "queued", 2, account="b", id=52, case_id=51, expected=1,
                          text=f"changed weekly meeting {MARKER}")
        assert ids(await lookup(other, MARKER)) == [52]
        assert ids(await lookup(app, MARKER)) == []
        with db:
            db.execute("UPDATE grants SET enabled=0 WHERE binding='second'")
        await lookup(other, MARKER, "denied")
        with db:
            db.execute("UPDATE grants SET enabled=1 WHERE binding='second'")
        await lookup(other, MARKER, "denied")
        assert await lookup(app, QUERY) == baseline
    for binding in ("first", "second"):
        async with reader(root, binary, binding) as app:
            assert ids(await lookup(app, MARKER)) == []


async def shared_control(root, binary, db):
    # Deliberately omit the audience boundary before BM25 on the shipped engine.
    await add(root, binary, VISIBLE)
    async with reader(root, binary) as app:
        assert ids(await lookup(app, QUERY)) == [1, 2]
        await add(root, binary, ["amber confidential"] * 50, 6)
        visible = [i for i in ids(await lookup(app, QUERY)) if i <= 5]
        assert visible == [2, 1], visible


async def constraints(root, binary, db):
    await add(root, binary, ["never send mail", "train leaves at noon"] + ["train"] * 7)
    with db:
        db.execute("UPDATE provenance SET mandatory=1, observed=10 WHERE run=1")
    async with reader(root, binary) as app:
        expected = (await lookup(app, ""))["constraints"]
        assert len(expected) == 1 and expected[0]["body"] == "never send mail"
        assert expected[0]["score"] is None and expected[0]["observed"] == 10
        for query in ("", "mail", "train", "nothing", '" * ('):
            result = await lookup(app, query)
            assert result["constraints"] == expected
            assert ids(result) == ([3, 4, 5, 6, 7] if query == "train" else [])
        async with writer(root, binary) as intake:
            await deliver(intake, "queued", 2, id=10, case_id=2, expected=1, text="train leaves at dusk")
        assert ids(await lookup(app, "noon")) == []
        corrected = (await lookup(app, "dusk"))["matches"]
        assert len(corrected) == 1 and corrected[0]["revision"] == 2 and corrected[0]["event"] == 10
        with db:
            db.execute("UPDATE provenance SET observed=10, expires=11 WHERE run IN (1,10)")
        assert (await lookup(app, "dusk"))["constraints"] == []
        assert ids(await lookup(app, "dusk OR noon")) == []
        with db:
            db.execute("UPDATE grants SET audience='B' WHERE binding='first'")
        await lookup(app, "train", "denied")
    async with reader(root, binary) as app:
        await lookup(app, "train", "denied")


async def provenance(root, binary, db):
    with db:
        db.execute("""CREATE TRIGGER reject BEFORE INSERT ON provenance
            BEGIN SELECT raise(ABORT,'synthetic failure'); END""")
    async with writer(root, binary) as app:
        await deliver(app, "unavailable")
    assert db.execute("SELECT count(*) FROM deliveries").fetchone() == (0,)
    with db:
        db.execute("DROP TRIGGER reject")
    await add(root, binary, ["legacy"])
    with db:
        db.execute("DROP TABLE provenance")
    async with writer(root, binary) as intake:
        await deliver(intake, "duplicate", 1, id=1, text="legacy")
        await deliver(intake, "queued", 1, id=2, case_id=2, text="known")
    assert db.execute("SELECT run,binding,generation FROM provenance").fetchall() == [(2, "first", 1)]
    with db:
        db.execute("INSERT INTO deliveries VALUES(-1,'pipe','a',-1,-1,1,'timer','owner','A',10)")
        db.execute("INSERT INTO provenance(run,binding,generation) VALUES(-1,'first',1)")
    async with reader(root, binary) as app:
        assert ids(await lookup(app, "timer OR legacy OR known")) == [2]
        with db:
            db.execute("UPDATE grants SET binding='new' WHERE binding='first'")
        await lookup(app, "known", "denied")
    async with reader(root, binary, "new") as app:
        assert ids(await lookup(app, "known")) == []
    async with reader(root, binary) as app:
        await lookup(app, "x" * 257, "too_large")
    await add(root, binary, ["large" * 8000] * 2, 3, "new")
    with db:
        db.execute("UPDATE provenance SET mandatory=1 WHERE run>=3")
    async with reader(root, binary, "new") as app:
        await lookup(app, "", "unavailable")


def size(db):
    return db.execute("SELECT page_count*page_size FROM pragma_page_count,pragma_page_size").fetchone()[0]


async def measure(root, binary, db):
    empty = size(db)
    await add(root, binary, VISIBLE)
    queries = {"amber": 1, "indigo report": 2, "plain": 3, "weekly meeting": 4,
               "notes": 5, "recurring gathering": 4, "minutes": 5}
    for start, end in ((6, 1000), (1001, 10000)):
        with db:
            db.executemany("""INSERT INTO deliveries SELECT ?, 'pipe','a', ?, ?,1,
                'routine entry','owner','A',10""", ((i, i, i) for i in range(start, end + 1)))
            db.execute("""INSERT INTO provenance(run,binding,generation)
                SELECT run,'first',1 FROM deliveries WHERE run>=?""", (start,))
        before = size(db)
        async with reader(root, binary) as app:
            misses = []
            for query, target in queries.items():
                if ids(await lookup(app, query)) != [target]:
                    misses.append(query)
            assert misses == ["recurring gathering", "minutes"], misses
            times = []
            for _ in range(7):
                begin = perf_counter_ns()
                assert ids(await lookup(app, QUERY)) == [1, 2]
                times.append(round((perf_counter_ns() - begin) / 1e6, 3))
            await clean_exit(app)
        assert size(db) == before
        print(f"rows={end} growth_bytes={before-empty} index_growth_bytes=0 "
              f"queries={queries} misses={misses} rebuild_lookup_ms={times} median_ms={median(times)}")


async def run(binary):
    print(f"installed_bytes={binary.stat().st_size}")
    for scenario in (ranking, shared_control, constraints, provenance, measure):
        with install(binary) as (root, installed):
            async with writer(root, installed) as app:
                await clean_exit(app)
            with closing(sqlite3.connect(root / "broski.db")) as db:
                provision(db)
                await scenario(root, installed, db)
            print("PASS", scenario.__name__)


if __name__ == "__main__":
    exercise_installed(run)
