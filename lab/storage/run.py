import json
import select
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path


def expect(actual, wanted):
    if actual != wanted:
        raise AssertionError(f"expected {wanted!r}, got {actual!r}")


@contextmanager
def writer(command, directory):
    with subprocess.Popen(
        command, cwd=directory, env={"HOME": str(directory)},
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
    ) as process:
        def call(op, sql="", *, error=False):
            process.stdin.write(json.dumps({"op": op, "sql_text": sql}) + "\n")
            process.stdin.flush()
            if not select.select([process.stdout], [], [], 5)[0]:
                raise TimeoutError((op, sql))
            reply = process.stdout.readline().strip()
            if not reply or reply.startswith("!") != error:
                raise AssertionError((op, sql, reply))
            return reply

        try:
            settings = {"journal_mode": ("WAL", "wal"), "synchronous": ("FULL", "2"),
                        "foreign_keys": ("ON", "1")}
            if sys.platform == "darwin":
                settings["fullfsync"] = ("ON", "1")
            for name, (value, expected) in settings.items():
                call("set", f"{name} = {value}")
                expect(call("mode" if name == "journal_mode" else "get", name), expected)
            yield call, process
            if process.poll() is None:
                process.stdin.close()
                expect(process.wait(timeout=5), 0)
        finally:
            if process.poll() is None:
                process.kill()


def intake(db, key):
    db("begin")
    expect(db("exec", f"INSERT INTO events VALUES({key}, 'synthetic note {key}')"), "1")
    expect(db("exec", f"INSERT INTO jobs VALUES({key}, NULL)"), "1")


def reconcile(db, key):
    found = db("query", f"SELECT count(*) FROM events WHERE id={key}")
    expect(db("query", f"SELECT count(*) FROM jobs WHERE id={key}"), found)
    if found == "0":
        intake(db, key)
        db("commit")
    expect(db("query", f"SELECT body FROM events WHERE id={key}"), f"synthetic note {key}")
    return found


SEARCH = "SELECT count(*) FROM search WHERE search MATCH 'synthetic'"


def check_index(db):
    expect(db("query", SEARCH), "23")
    expect(db("query", "SELECT count(*) FROM search WHERE search MATCH 'missing'"), "0")


def rebuild(db, blood):
    create = "CREATE VIRTUAL TABLE search USING fts5(body, content='events', content_rowid='id')"
    db("exec", create)
    expect(db("query", SEARCH), "0")
    result = db("exec", "INSERT INTO search(search) VALUES('rebuild')", error=blood)
    if blood:
        expect(result, "!Error.Usage")
        expect(db("query", SEARCH), "0")
        print("FTS5 rebuild:", result)
    else:
        check_index(db)
        print("FTS5 rebuild: ok")
    db("begin")
    db("exec", "DROP TABLE search")
    db("exec", create)
    db("exec", "INSERT INTO search(rowid, body) SELECT id, body FROM events")
    db("commit")
    check_index(db)


def compare(command, root, blood):
    with writer(command, root) as (db, _):
        db("exec", "CREATE TABLE events(id INTEGER PRIMARY KEY, body TEXT NOT NULL)")
        db("exec", "CREATE TABLE jobs(id INTEGER PRIMARY KEY REFERENCES events(id), owner TEXT)")
        orphan = db("exec", "INSERT INTO jobs VALUES(99, NULL)", error=True)
        expect(orphan, "!Error.ForeignKeyViolation" if blood else "!SQLITE_CONSTRAINT_FOREIGNKEY")
        print("WAL FULL FK", "fullfsync" if sys.platform == "darwin" else "", orphan)
        intake(db, 1)
        db("commit")

    with writer(command, root) as (a, _), writer(command, root) as (b, _):
        claim = "UPDATE jobs SET owner='{}' WHERE id=1 AND owner IS NULL"
        a("begin")
        expect(a("exec", claim.format("first")), "1")
        busy = b("begin", error=True)
        expect(busy, "!Error.Busy" if blood else "!SQLITE_BUSY")
        a("commit")
        b("begin")
        expect(b("exec", claim.format("second")), "0")
        b("commit")
        expect(b("query", "SELECT owner FROM jobs WHERE id=1"), "first")
        print("blocked:", busy, "claims: 1/0")
        samples = []
        retries = []
        for key in range(2, 22):
            a("begin")
            start = time.perf_counter_ns()
            expect(b("begin", error=True), busy)
            a("rollback")
            released = time.perf_counter_ns()
            intake(b, key)
            b("commit")
            end = time.perf_counter_ns()
            samples.append((end - start) / 1e6)
            retries.append((end - released) / 1e6)
        for label, times in [("contended", samples), ("after release", retries)]:
            times.sort()
            print(label, "ms min/p50/p95/max:", *(round(times[i], 3) for i in (0, 9, 18, 19)))

    for key, committed in [(22, False), (23, True)]:
        with writer(command, root) as (db, process):
            intake(db, key)
            expect(db("cut_after" if committed else "cut_before"), "cut")
            process.kill()
            expect(process.wait(timeout=5), -9)
        with writer(command, root) as (db, _):
            expect(reconcile(db, key), str(int(committed)))
            expect(reconcile(db, key), "1")

    restored = root / "restored"
    restored.mkdir()
    for name in ("events.db", "events.db-wal"):
        if (root / name).exists():
            shutil.copyfile(root / name, restored / name)
    with writer(command, restored) as (db, _):
        expect(db("query", "SELECT count(*) FROM events JOIN jobs USING(id)"), "23")
        for key in range(1, 24):
            expect(db("query", f"SELECT body FROM events WHERE id={key}"), f"synthetic note {key}")
        expect(db("query", "SELECT owner FROM jobs WHERE id=1"), "first")
        print("reopen, lost acknowledgement, restore: ok")
        rebuild(db, blood)
    with writer(command, restored) as (db, _):
        check_index(db)
        print("manual index rebuild and reopen: ok")


if __name__ == "__main__":
    upstream = [sys.executable, "-I", Path(__file__).resolve().with_name("upstream.py")]
    probe = [Path(sys.argv[1]).resolve(strict=True)]
    for trial in (1, 2):
        for cmd in (upstream, probe):
            blood = cmd is probe
            print(trial, "Blood 0.0.25" if blood else "SQLite " + sqlite3.sqlite_version, flush=True)
            with tempfile.TemporaryDirectory() as tmp:
                compare(cmd, Path(tmp), blood)
