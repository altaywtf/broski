"""Observe autonomous work through the installed daemon, its database and the receiver."""

import asyncio
from contextlib import contextmanager
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
from time import time

from coordination import EVENT, deliver, writer
from deadlines import daemon
from recovery import accept, receiver, scenario
from run import ROOT, clean_exit, exercise_installed, frame, kill

BASE = int(time()) - 3600


async def queue(root, binary, *items):
    async with writer(root, binary) as app:
        for event, case, revision, text in items:
            await deliver(app, "queued", revision, id=event, case_id=case, expected=revision-1,
                          deadline=BASE + event, text=text)
        await clean_exit(app)


async def completed(db, event):
    async with asyncio.timeout(5):
        while True:
            row = db.execute("""SELECT q.result FROM refreshes q JOIN deliveries d USING(run)
                JOIN runs r USING(run) JOIN effects e USING(run)
                WHERE d.event=? AND r.state='completed' AND e.action='refresh' AND e.state='completed'""",
                             (event,)).fetchone()
            if row:
                return json.loads(row[0])
            await asyncio.sleep(0.01)


async def autonomous(root, binary, db):
    await queue(root, binary, (10, 10, 1, EVENT["text"]))
    async with daemon(root, binary) as a, receiver(root) as sink:
        attempt = await a.claim(10)
        await accept(a, sink, 10, attempt)
        await clean_exit(sink)
        await queue(root, binary, (11, 10, 2, "review after receipt"),
                    (12, 12, 1, "review the forecast"), (13, 12, 2, "check flood warning"),
                    (14, 14, 1, EVENT["text"]), (15, 15, 1, "authorize_refresh"))
        await a.call("authorize_refresh", "authorized", 11, revision=2)
        await a.check(11, 2, next="receiver")
        await a.call("authorize_refresh", "stale", 12)
        await a.call("authorize_refresh", "invalid", 13, revision=2, text="not allowed")
        await a.call("authorize_refresh", "stale", 13, revision=2, owner=a.owner+1)
        await a.call("authorize_refresh", "authorized", 13, revision=2)
        await a.call("authorize_refresh", "stale", 13, revision=2)
        await a.call("approve", "denied", 13, revision=2, text="check flood warning")
        await a.check(13, 2, next="daemon")
        write = await a.claim(14)
        await a.call("authorize_refresh", "stale", 14)
        db.execute("BEGIN IMMEDIATE")
        try:
            await a.call("stop", "admitted", 14, text="withdraw")
            await kill(a.app)
        finally:
            db.rollback()
    db.executescript("""CREATE TABLE completions(run INTEGER PRIMARY KEY);
        CREATE TRIGGER record_refresh AFTER UPDATE OF result ON refreshes
        BEGIN INSERT INTO completions VALUES(new.run); END;""")
    async with daemon(root, binary, live=True) as b:
        result = await completed(db, 13)
        await kill(b.app)
    async with daemon(root, binary, live=True) as c:
        await c.check(10, effect="uncertain", attempt=attempt, next="receiver", owner=a.owner)
        blocked = await c.check(11, 2, next="receiver")
        assert blocked["refresh"]["result"] is None
        status = await c.check(13, 2, state="completed", effect="completed", next="operator", attempt=0)
        refresh = status["refresh"]
        assert refresh["authorized_by"] == a.owner and refresh["generation"] == 1
        assert refresh["authorized"] <= result["as_of"]
        assert refresh["result"] == result == dict(
            event=13, revision=2, due=BASE+13, previous_due=BASE+12,
            overdue_seconds=result["as_of"]-BASE-13, as_of=result["as_of"], completed_by=b.owner, next="operator")
        assert result["overdue_seconds"] > 0
        await c.check(14, saved=None, sent=None, effect="proposed", next="operator")
        await c.call("send", "stale", 14, write)
        await c.check(15, effect="proposed", refresh=None, next="operator")
        assert db.execute("SELECT run FROM completions").fetchall() == [(status["run"],)]
        assert db.execute("SELECT count(*) FROM attempts").fetchone() == (2,)
        assert [json.loads(line)["attempt"] for line in (root / "sink").read_bytes().splitlines()] == [attempt]
        await c.call("confirm", "confirmed", 10, attempt, text="receiver ledger")
        assert (await completed(db, 11))["previous_due"] == BASE + 10
        await clean_exit(c.app)
    await queue(root, binary, (16, 12, 3, "recheck flood warning"))
    async with daemon(root, binary) as d:
        prior = await d.check(13, 2, state="completed", next="operator", superseded=1)
        assert prior["refresh"] == refresh
        await d.call("authorize_refresh", "authorized", 16, revision=3)
        await d.call("stop", "admitted", 16, revision=3, text="withdraw case")
        await d.read("saved", 16)
        earlier = await d.check(13, 2, state="stopping", effect="completed", next="worker")
        assert earlier["refresh"] == refresh and earlier["reason"] == "withdraw case"
        await clean_exit(d.app)


async def invalidated(root, binary, db):
    await queue(root, binary, *((i, i, 1, "private") for i in range(10, 48)))
    async with daemon(root, binary) as a:
        for i in range(10, 43):
            await a.call("authorize_refresh", "authorized", i)
        await kill(a.app)
    with db:
        db.execute("UPDATE grants SET enabled=0")
        db.execute("UPDATE grants SET enabled=1")
    async with daemon(root, binary) as b:
        for i in range(43, 48):
            await b.call("authorize_refresh", "authorized", i)
        await b.call("stop", "admitted", 43, text="cancel")
        await b.read("saved", 43)
        async with writer(root, binary) as app:
            await deliver(app, "queued", 1, id=49, case_id=49, deadline=7258118400)
            await clean_exit(app)
        await b.call("authorize_refresh", "authorized", 49)
        await queue(root, binary, (48, 44, 2, "corrected"))
        for i in range(1, 9):
            await b.schedule(i, BASE)
        await kill(b.app)
    db.executescript("""CREATE TABLE progress(timers INTEGER);
        CREATE TRIGGER observe_refresh AFTER UPDATE OF result ON refreshes
        BEGIN INSERT INTO progress SELECT count(*) FROM occurrences; END;""")
    async with daemon(root, binary, live=True) as c:
        await completed(db, 47)
        await c.check(43, effect="cancelled", next="worker")
        await c.check(44, superseded=1, next="none")
        await c.check(48, 2, refresh=None, next="operator")
        await c.check(10, next="operator")
        await c.check(49, next="daemon", state="pending")
        async with asyncio.timeout(5):
            while db.execute("SELECT count(*) FROM occurrences").fetchone() != (8,):
                await c.check(45, next="operator")
        assert db.execute("""SELECT event FROM refreshes JOIN deliveries USING(run)
                             WHERE result IS NOT NULL ORDER BY event""").fetchall() == [(45,), (46,), (47,)]
        counts = [row[0] for row in db.execute("SELECT timers FROM progress ORDER BY rowid")]
        assert 0 < counts[0] < counts[1] < counts[2] < 8, counts
        assert not db.execute("SELECT 1 FROM attempts").fetchone()
        await clean_exit(c.app)


async def atomic_refresh(root, binary, db):
    await queue(root, binary, (10, 10, 1, "private"))
    async with daemon(root, binary) as a:
        await a.call("authorize_refresh", "authorized", 10)
        await kill(a.app)
    for fault in ("UPDATE grants SET enabled=0; UPDATE grants SET enabled=1;",
                  "SELECT RAISE(ABORT,'lost completion');"):
        db.executescript(f"""CREATE TRIGGER change_before_commit AFTER UPDATE OF result ON refreshes
                            BEGIN {fault} END;""")
        async with daemon(root, binary, live=True) as b:
            await b.read("unavailable", 0)
            await clean_exit(b.app)
        assert db.execute("""SELECT result,r.state,e.state FROM refreshes JOIN runs r USING(run)
                             JOIN effects e USING(run)""").fetchall() == [(None, "pending", "proposed")]
        db.execute("DROP TRIGGER change_before_commit")
    async with daemon(root, binary, live=True) as c:
        await completed(db, 10)
        await clean_exit(c.app)


async def large_commitments(root, binary, db):
    async with writer(root, binary) as app:
        for event, char in enumerate(("x", '"', "\x01"), 10):
            item = EVENT | dict(id=event, case_id=event, deadline=BASE, text="")
            width = len(json.dumps(char))-2
            count, tail = divmod(65536 - (len(frame(**item))-1), width)
            item["text"] = char * count + "x" * tail
            assert len(frame(**item)) == 65537
            await deliver(app, "queued", 1, **item)
        await clean_exit(app)
    async with daemon(root, binary) as a:
        for event in range(10, 13):
            await a.call("authorize_refresh", "authorized", event)
        await clean_exit(a.app)
    async with daemon(root, binary, live=True) as b:
        await completed(db, 12)
        for event in range(10, 13):
            status = await b.check(event, state="completed", next="operator")
            result = status["refresh"]["result"]
            assert (result["event"], result["revision"]) == (event, 1)
            assert len(json.dumps(status)) < 2048
        await b.check(1, state="pending")
        await clean_exit(b.app)


@contextmanager
def instrumented():
    """Pause after SQLite releases the selection snapshot, before the writer transaction."""
    with tempfile.TemporaryDirectory() as tmp:
        stage = Path(tmp)
        for path in [*ROOT.glob("*.blood"), ROOT / "package.lock"]:
            shutil.copy(path, stage)
        shutil.copytree(ROOT / "native", stage / "native")
        store = stage / "native/store.c"
        source = store.read_text()
        anchor = "    int rc = sqlite3_finalize(s);"
        assert source.count(anchor) == 1
        source = source.replace(anchor, r'''
    static int inject;
    int steps = s ? sqlite3_stmt_status(s, SQLITE_STMTSTATUS_VM_STEP, 0) : 0;
    int rc = sqlite3_finalize(s);
    if (len >= 9 && !memcmp(sql, "WITH page", 9) && result > 0) {
        dprintf(1, "selected %lld %d\n", (long long)result, steps);
        char gate;
        if (read(0, &gate, 1) != 1) return -1;
        inject = gate == 'R';
    }
    if (len >= 20 && !memcmp(sql, "UPDATE refreshes AS ", 20)) {
        dprintf(1, "result %lld %d\n", (long long)result, steps);
        if (inject) dprintf(1, "{\"v\":1,\"kind\":\"request\"}\n");
    }
''')
        store.write_text(source.replace("#include <errno.h>", "#include <errno.h>\n#include <stdio.h>"))
        subprocess.run(["blood", "pkg", "fetch"], cwd=stage, check=True)
        binary = stage / "probe"
        subprocess.run(["blood", "build", "-o", binary], cwd=stage, check=True)
        yield binary


async def observation(client, label):
    line = await asyncio.wait_for(client.app.stdout.readline(), 4)
    kind, value, steps = line.decode().split()
    assert kind == label, line
    return int(value), int(steps)


async def committed_change(root, binary, db):
    await queue(root, binary, (10, 10, 1, "private"))
    async with daemon(root, binary) as a:
        await a.call("authorize_refresh", "authorized", 10)
        await clean_exit(a.app)
    async with daemon(root, binary, live=True) as b:
        assert (await observation(b, "selected"))[0] == 10
        with db:
            db.execute("UPDATE grants SET enabled=0")
        with db:
            db.execute("UPDATE grants SET enabled=1")
        b.app.stdin.write(b"G")
        assert (await observation(b, "result"))[0] == 0
        await clean_exit(b.app)
    async with daemon(root, binary, live=True) as c:
        status = await c.check(10, state="pending", next="operator")
        assert status["refresh"]["generation"] == 1 and status["refresh"]["result"] is None
        assert db.execute("SELECT generation FROM grant_versions WHERE binding='first'").fetchone() == (3,)
        await clean_exit(c.app)


async def measured_refresh(root, binary, db):
    async def measure(event, revision, gate):
        async with daemon(root, binary) as a:
            await a.call("authorize_refresh", "authorized", event, revision=revision)
            await clean_exit(a.app)
        async with daemon(root, binary, live=True) as b:
            run, selection = await observation(b, "selected")
            assert run == db.execute("SELECT run FROM deliveries WHERE event=?", (event,)).fetchone()[0]
            b.app.stdin.write(gate)
            changed, update = await observation(b, "result")
            assert changed == 1
            await completed(db, event)
            try:
                await kill(b.app)
            except AssertionError as error:
                if gate != b"R" or str(error) != "unexpected output before SIGKILL":
                    raise
                print("PASS due: caught injected request on restart")
            else:
                assert gate != b"R", "missed injected request"
            return selection, update

    await queue(root, binary, (10, 10, 1, "short"))
    short = await measure(10, 1, b"R")
    async with writer(root, binary) as app:
        for i in range(1, 1002):
            await deliver(app, "queued", i, id=10000+i, case_id=11, expected=i-1, deadline=BASE)
            await deliver(app, "queued", 1, id=20000+i, case_id=20000+i, deadline=BASE)
        await clean_exit(app)
    long = await measure(11001, 1001, b"G")
    print("Refresh SQLite VM steps (selection, result), short / 1001 revisions + 1001 unrelated:", short, long)
    assert all(b < 2*a for a, b in zip(short, long)), (short, long)


async def run(binary):
    async with asyncio.timeout(30):
        for check in (autonomous, invalidated, atomic_refresh, large_commitments):
            await scenario(binary, check)
            print(f"PASS due: {check.__name__}", flush=True)
    with instrumented() as probe:
        async with asyncio.timeout(45):
            for check in (committed_change, measured_refresh):
                await scenario(probe, check)
                print(f"PASS due: {check.__name__}", flush=True)


if __name__ == "__main__":
    exercise_installed(run)
