"""Drive the packaged daemon and a separate synthetic recording receiver."""

import asyncio
from contextlib import AsyncExitStack, asynccontextmanager, closing
import json
import os
import socket
import sqlite3
import sys
from time import monotonic_ns

from coordination import EVENT, deliver, writer
from integrated import install
from run import ROOT, child, clean_exit, exercise_installed, expect, frame, kill


def receiver(root):
    return child(root, sys.executable, "-I", ROOT / "lab/receiver.py")


class Client:
    def __init__(self, process, owner, instance):
        self.app = process
        self.owner = owner
        self.instance = instance

    async def read(self, kind, event):
        line = await self.app.stdout.readline()
        if not line:
            raise AssertionError(f"EOF waiting for {kind}")
        response = json.loads(line)
        if response["kind"] != kind or response["id"] != event or response["v"] != 1:
            raise AssertionError(f"expected {kind} for {event}, got {response}")
        return response

    async def call(self, op, kind, event=1, attempt=0, **extra):
        exact = op in ("approve", "send")
        cmd = dict(v=1, op=op, owner=self.owner, id=event, revision=1, attempt=attempt,
                   destination="private" if exact else "", text=EVENT["text"] if exact else "")
        self.app.stdin.write(frame(**(cmd | extra)))
        return await self.read(kind, 0 if kind == "invalid" else event)

    async def claim(self, event=1, revision=1):
        attempt = (await self.call("approve", "approved", event, revision=revision))["attempt"]
        await self.call("claim", "claimed", event, attempt, revision=revision)
        return attempt

    async def check(self, event=1, revision=1, **expected):
        status = json.loads((await self.call("status", "status", event, revision=revision))["text"])
        if any(status[k] != v for k, v in expected.items()):
            raise AssertionError(f"expected {expected}, got {status}")
        return status


@asynccontextmanager
async def daemon(root, binary):
    async with child(root, binary, "--daemon", "first") as app:
        ready = json.loads(await app.stdout.readline())
        if ready["kind"] != "ready" or not ready["owner"]:
            raise AssertionError(ready)
        yield Client(app, ready["owner"], ready["instance"])


async def seed(root, binary, db):
    async with writer(root, binary) as app:
        await deliver(app, "denied")
        with db:
            db.execute("INSERT INTO grants VALUES('first','pipe','a','owner','private',1)")
        for event in range(1, 10):
            await deliver(app, "queued", 1, id=event, case_id=event)
        await clean_exit(app)


async def accept(client, worker, event, attempt):
    request = await client.call("send", "request", event, attempt)
    if (request["case_id"], request["revision"], request["owner"], request["text"], request["instance"]) != (
        event, 1, client.owner, EVENT["text"], client.instance
    ):
        raise AssertionError(request)
    worker.stdin.write(frame(**request))
    await expect(worker, kind="accepted", attempt=attempt)


async def interrupted(root, binary, db):
    async with receiver(root) as stalled:
        async with daemon(root, binary) as a:
            async with child(root, binary, "--daemon", "first") as second:
                if json.loads(await second.stdout.readline())["kind"] != "unavailable":
                    raise AssertionError("second dispatch owner admitted")
                await clean_exit(second)
            await a.call("approve", "denied", destination="other")
            await a.call("approve", "denied", text="different")
            attempt = await a.claim()
            await a.call("claim", "stale", attempt=attempt)
            await a.call("send", "denied", attempt=attempt, text="different")
            await a.call("send", "stale", attempt=attempt + 1)
            await accept(a, stalled, 1, attempt)
            await a.call("send", "stale", attempt=attempt)
            await kill(a.app)
        async with daemon(root, binary) as b:
            if b.instance != a.instance or b.owner == a.owner:
                raise AssertionError("restart lost instance or reused owner")
            await b.check(effect="uncertain", next="receiver", attempt=attempt, owner=a.owner)
            await b.call("reply", "stale", attempt=attempt, text="late")
            await b.call("approve", "stale")
            await b.call("send", "stale", attempt=attempt)
            db.execute("BEGIN IMMEDIATE")
            try:
                start = monotonic_ns()
                async with asyncio.timeout(0.4):
                    await b.call("stop", "admitted", text="cancel")
                    admitted = monotonic_ns()
                    await b.call("send", "stopping", attempt=attempt)
                    await b.check(2, effect="proposed")
            finally:
                db.rollback()
            await b.read("saved", 1)
            saved = monotonic_ns()
            interrupt = await b.read("interrupt", 1)
            await b.check(state="stopping", effect="uncertain", ended=None, reason="cancel")
            await kill(b.app)
        async with daemon(root, binary) as c:
            await c.check(state="stopping", effect="uncertain", proof=None)
            await c.call("reply", "stale", attempt=attempt, text="late")
            async with receiver(root) as fast:
                other = await c.claim(2)
                await accept(c, fast, 2, other)
                await clean_exit(fast)
                await c.call("reply", "received", 2, other, text="done")
                await c.check(2, effect="uncertain", reply="done")
                await c.call("confirm", "confirmed", 2, other, text="receipt B")
                await c.check(2, effect="confirmed", state="completed")
            if stalled.returncode is not None:
                raise AssertionError("worker ended before interruption")
            stalled.stdin.write(frame(**interrupt))
            await clean_exit(stalled)
            await c.call("ended", "stopped", attempt=attempt, text="receiver exited")
            ended = monotonic_ns()
            await c.check(state="stopped", proof="receiver exited", effect="uncertain", next="receiver")
            await c.call("stop", "admitted", text="duplicate")
            await c.read("stopped", 1)
            async with writer(root, binary) as intake:
                await deliver(intake, "queued", 2, id=11, case_id=1, expected=1)
                await clean_exit(intake)
            await c.call("approve", "stale", 11, revision=2)
            await c.check(11, revision=2, next="receiver")
            await c.call("confirm", "confirmed", attempt=attempt, text="receipt A")
            await c.call("approve", "approved", 11, revision=2)
            await c.call("failed", "stale", attempt=attempt, text="contradiction")
            await c.check(state="stopped", effect="confirmed", evidence="receipt A")
            await clean_exit(c.app)
        print("Stop elapsed ms (includes restart and B):", {
            name: round((point - start) / 1e6, 3)
            for name, point in (("admitted", admitted), ("saved", saved), ("confirmed cessation", ended))
        })
    observed = [json.loads(line)["attempt"] for line in (root / "sink").read_bytes().splitlines()]
    if observed != [attempt, other]:
        raise AssertionError(observed)


async def lost_stop(root, binary, db):
    async with daemon(root, binary) as a:
        attempt = (await a.call("approve", "approved", 3))["attempt"]
        db.execute("BEGIN IMMEDIATE")
        try:
            await a.call("stop", "admitted", 3, text="withdraw")
            await a.call("claim", "stopping", 3, attempt)
            await kill(a.app)
        finally:
            db.rollback()
    async with daemon(root, binary) as b:
        await b.check(3, effect="proposed", saved=None)
        await b.call("approve", "stale", 3, owner=a.owner)
        await b.call("claim", "stale", 3, attempt)
        await b.call("send", "stale", 3, attempt)
        await b.call("wake", "invalid", 3)
        await b.call("claim", "invalid", 3, attempt, scope="grant")
        await b.call("claim", "invalid", 3, attempt, v=2)
        await b.claim(3)
        await clean_exit(b.app)


async def races(root, binary, db):
    async with daemon(root, binary) as a:
        attempt = await a.claim(4)
        async with writer(root, binary) as intake:
            await deliver(intake, "queued", 2, id=10, case_id=4, expected=1)
            await clean_exit(intake)
        await a.call("send", "stale", 4, attempt)
        await a.check(4, superseded=1)
        corrected = await a.claim(10, 2)
        await a.call("stop", "admitted", 10, revision=2, text="withdraw")
        await a.read("saved", 10)
        await a.call("ended", "stopped", 4, text="first claim withdrawn")
        await a.call("ended", "stopped", 10, revision=2, text="correction withdrawn")
        await a.call("send", "stale", 10, corrected, revision=2)
        attempt = await a.claim(5)
        with db:
            db.execute("UPDATE grants SET enabled=0")
        await a.call("send", "denied", 5, attempt)
        with db:
            db.execute("UPDATE grants SET enabled=1")
        await a.call("send", "denied", 5, attempt)
        await clean_exit(a.app)
    async with daemon(root, binary) as b:
        attempt = await b.claim(6)
        db.executescript("""
            CREATE TRIGGER revoke_before_transport AFTER UPDATE OF state ON effects
            WHEN new.state='uncertain' BEGIN UPDATE grants SET enabled=0; END;
        """)
        await b.call("send", "uncertain", 6, attempt)
        await clean_exit(b.app)
        db.execute("DROP TRIGGER revoke_before_transport")
        with db:
            db.execute("UPDATE grants SET enabled=1")
    async with daemon(root, binary) as c:
        await c.check(6, effect="uncertain")
        await c.call("failed", "failed", 6, attempt, text="receiver proved no request")
        await c.check(6, effect="failed")
        await clean_exit(c.app)


async def paused_transport(root, binary, db):
    async with daemon(root, binary) as a:
        attempt = await a.claim(7)
        db.execute("BEGIN IMMEDIATE")
        try:
            await a.call("send", "busy", 7, attempt)
            await a.call("stop", "admitted", 7, text="cancel paused request")
            await a.call("send", "stopping", 7, attempt)
            a.app.stdin.close()
        finally:
            db.rollback()
        await a.read("saved", 7)
        await clean_exit(a.app)
    async with daemon(root, binary) as b:
        await b.check(7, state="stopping", effect="cancelled", sent=None,
                      pending=[dict(id=7, revision=1, attempt=0)])
        await b.call("send", "stale", 7, attempt)
        await b.call("reply", "stale", 7, attempt, text="obsolete")
        await b.call("ended", "stale", 7, attempt + 1, text="wrong attempt")
        await b.check(7, ended=None, reply=None)
        await b.call("ended", "stopped", 7, text="claim withdrawn")
        await b.call("approve", "approved", 8)
        await b.call("stop", "admitted", 8, text="before claim")
        await b.read("saved", 8)
        await b.call("ended", "stopped", 8, text="approval withdrawn")
        await clean_exit(b.app)


async def claim_rollback(root, binary, db):
    async with daemon(root, binary) as a:
        attempt = (await a.call("approve", "approved", 9))["attempt"]
        db.executescript("""
            CREATE TRIGGER lose_claim BEFORE UPDATE OF state ON effects
            WHEN new.state='claimed' BEGIN SELECT RAISE(ABORT,'lost claim'); END;
        """)
        await a.call("claim", "unavailable", 9, attempt)
        await clean_exit(a.app)
        db.execute("DROP TRIGGER lose_claim")
    if db.execute("SELECT claimed,sent FROM attempts WHERE attempt=?", (attempt,)).fetchone() != (None, None):
        raise AssertionError("claim failure consumed the approval")
    async with daemon(root, binary) as b:
        await b.call("send", "stale", 9, attempt)
        await b.check(9, effect="proposed")
        await clean_exit(b.app)


async def case_stop(root, binary, db):
    with db:
        db.execute("INSERT INTO grants VALUES('other','pipe','b','owner','private',1)")
    async with writer(root, binary, "other") as other:
        await deliver(other, "queued", 1, id=9, case_id=9, account="b")
        await clean_exit(other)
    async with (daemon(root, binary) as a, writer(root, binary) as intake,
                receiver(root) as worker_one, receiver(root) as worker_two):
        await deliver(intake, "duplicate", 1, id=9, case_id=9)
        first = await a.claim(9)
        await accept(a, worker_one, 9, first)
        await a.call("confirm", "confirmed", 9, first, text="accepted, still running")
        await deliver(intake, "queued", 2, id=12, case_id=9, expected=1)
        second = await a.claim(12, 2)
        request = await a.call("send", "request", 12, second, revision=2)
        worker_two.stdin.write(frame(**request))
        await expect(worker_two, kind="accepted", attempt=second)
        await deliver(intake, "queued", 3, id=13, case_id=9, expected=2)
        db.execute("BEGIN IMMEDIATE")
        try:
            await a.call("stop", "admitted", 13, revision=3, text="whole case")
            await a.call("send", "stopping", 9, first)
            await a.call("reply", "stopping", 12, second, revision=2, text="late")
        finally:
            db.rollback()
        await a.read("saved", 13)
        for event, revision, attempt, worker in ((9, 1, first, worker_one), (12, 2, second, worker_two)):
            interrupt = await a.read("interrupt", event)
            if (interrupt["attempt"], interrupt["revision"]) != (attempt, revision):
                raise AssertionError(interrupt)
            worker.stdin.write(frame(**interrupt))
            await clean_exit(worker)
        await a.call("ended", "stale", 13, revision=3, text="no attempt")
        await a.check(9, effect="confirmed", state="stopping")
        await a.check(12, 2, effect="uncertain", state="stopping")
        await a.call("ended", "stopped", 9, first, text="first worker exited")
        await a.check(13, 3, state="stopping", pending=[
            dict(id=12, revision=2, attempt=second), dict(id=13, revision=3, attempt=0),
        ])
        await clean_exit(intake)
        await kill(a.app)
    async with daemon(root, binary) as b:
        await b.call("ended", "stale", 13, revision=3, text="still waiting")
        await b.call("ended", "stale", 12, first, revision=2, text="wrong worker")
        await b.call("ended", "stale", 12, second, revision=2, text="first worker exited")
        await b.call("ended", "stopped", 12, second, revision=2, text="second worker exited")
        await b.call("ended", "stopped", 13, revision=3, text="local queue drained")
        await b.check(9, effect="confirmed", state="stopped", proof="first worker exited")
        await b.check(12, 2, effect="uncertain", state="stopped", proof="second worker exited")
        await b.check(13, 3, effect="cancelled", state="stopped")
        await clean_exit(b.app)
    if db.execute("""SELECT runs.state,effects.state FROM deliveries JOIN runs USING(run)
                     JOIN effects USING(run) WHERE account='b'""").fetchall() != [("pending", "proposed")]:
        raise AssertionError("stop crossed account boundary")


@asynccontextmanager
async def gated_daemon(root, binary):
    rx, tx = os.pipe()
    with os.fdopen(rx, "rb", buffering=0) as source, os.fdopen(tx, "wb", buffering=0) as pipe:
        reader = asyncio.StreamReader()
        transport, _ = await asyncio.get_running_loop().connect_read_pipe(
            lambda: asyncio.StreamReaderProtocol(reader), source)
        app = await asyncio.create_subprocess_exec(binary, "--daemon", "first", cwd=root,
            env={"HOME": str(root)}, stdin=asyncio.subprocess.PIPE, stdout=pipe)
        app.stdout = reader
        try:
            ready = json.loads(await reader.readline())
            assert ready["kind"] == "ready"
            yield Client(app, ready["owner"], ready["instance"]), transport, pipe
        finally:
            transport.close()
            if app.returncode is None:
                app.kill()
                await app.wait()


async def hold_after_commit(db, transport, pipe):
    # Block the saved frame until the writer owns SQLite again.
    transport.pause_reading()
    try:
        os.set_blocking(pipe.fileno(), False)
        size = 0
        for chunk in (b"x" * 4096, b"x"):
            while n := pipe.write(chunk):
                size += n
        assert size
        pipe.close()
        db.rollback()
        async with asyncio.timeout(0.8):
            while not db.execute("SELECT 1 FROM stops JOIN deliveries USING(run) WHERE event=25").fetchone():
                await asyncio.sleep(0.001)
        db.execute("BEGIN IMMEDIATE")
        return size
    finally:
        transport.resume_reading()


async def busy_interrupts(root, binary, db):
    async with gated_daemon(root, binary) as (d, transport, pipe), writer(root, binary) as intake, AsyncExitStack() as workers:
        sent = []
        for revision in range(1, 6):
            event = 20 + revision
            await deliver(intake, "queued", revision, id=event, case_id=21, expected=revision-1)
            attempt = await d.claim(event, revision)
            worker = await workers.enter_async_context(receiver(root))
            request = await d.call("send", "request", event, attempt, revision=revision)
            worker.stdin.write(frame(**request))
            await expect(worker, kind="accepted", attempt=attempt)
            await d.call("confirm", "confirmed", event, attempt, revision=revision, text=f"accepted {event}")
            sent.append((event, revision, attempt, worker))
        await clean_exit(intake)
        db.execute("BEGIN IMMEDIATE")
        try:
            await d.call("stop", "admitted", 25, revision=5, text="whole case")
            await d.call("stop", "admitted", 2, text="other case")
            size = await hold_after_commit(db, transport, pipe)
            assert await d.app.stdout.readexactly(size) == b"x" * size
            await d.read("saved", 25)
            for event, revision, attempt, worker in sent:
                async with asyncio.timeout(2):
                    interrupt = await d.read("interrupt", event)
                assert (interrupt["revision"], interrupt["attempt"]) == (revision, attempt)
                worker.stdin.write(frame(**interrupt))
            assert not db.execute("SELECT 1 FROM stops JOIN deliveries USING(run) WHERE event=2").fetchone()
        finally:
            db.rollback()
        await d.read("saved", 2)
        for _, _, _, worker in sent:
            await clean_exit(worker)
        await clean_exit(d.app)
    print("PASS committed fifth interrupt while a writer blocked an unrelated stop")


async def busy_status(root, binary, db):
    async with daemon(root, binary) as a:
        db.execute("BEGIN IMMEDIATE")
        try:
            await a.call("stop", "admitted", 8, text="busy")
            start = monotonic_ns()
            for _ in range(1000):
                await a.check(2)
        finally:
            db.rollback()
        await a.read("saved", 8)
        print("Stop saved after 1000 status round trips, ms:", round((monotonic_ns() - start) / 1e6, 3))
        await a.check(8, state="stopping")
        await clean_exit(a.app)


async def inconsistent_attempt(root, binary, db):
    async with daemon(root, binary) as a:
        attempt = await a.claim(6)
        await a.call("send", "request", 6, attempt)
        await kill(a.app)
    with db:
        db.execute("UPDATE effects SET state='cancelled' WHERE state='uncertain'")
    async with writer(root, binary) as intake:
        await deliver(intake, "queued", 2, id=10, case_id=6, expected=1)
        await clean_exit(intake)
    async with child(root, binary, "--daemon", "first") as app:
        if json.loads(await app.stdout.readline())["kind"] != "unavailable":
            raise AssertionError("accepted inconsistent transport history after restart")
        await clean_exit(app)


async def unsent_revisions(root, binary, db):
    async with writer(root, binary) as intake:
        await deliver(intake, "queued", 2, id=10, case_id=1, expected=1)
        await deliver(intake, "queued", 2, id=11, case_id=2, expected=1)
        await clean_exit(intake)
    async with daemon(root, binary) as a:
        attempt = await a.claim(11, 2)
        await a.call("send", "request", 11, attempt, revision=2)
        for event in (10, 11):
            await a.call("stop", "admitted", event, revision=2, text="stop revisions")
            await a.read("saved", event)
        await a.read("interrupt", 11)
        await kill(a.app)
    async with daemon(root, binary) as b:
        await b.call("ended", "stale", 10, revision=2, text="premature")
        await b.check(10, 2, state="stopping", pending=[
            dict(id=1, revision=1, attempt=0), dict(id=10, revision=2, attempt=0),
        ])
        await b.call("ended", "stopped", 1, text="first queue drained")
        await b.call("ended", "stopped", 10, revision=2, text="second queue drained")
        await b.check(1, state="stopped", proof="first queue drained")
        await b.check(10, 2, state="stopped", pending=[])
        await b.call("ended", "stopping", 11, attempt, revision=2, text="receiver stopped")
        await b.check(11, 2, state="stopping", pending=[dict(id=2, revision=1, attempt=0)])
        await kill(b.app)
    async with daemon(root, binary) as c:
        await c.check(11, 2, state="stopping", pending=[dict(id=2, revision=1, attempt=0)])
        await c.call("ended", "stopped", 2, text="earlier queue drained")
        await c.check(11, 2, state="stopped", effect="uncertain", proof="receiver stopped", pending=[])
        await clean_exit(c.app)
    with db:
        if db.execute("""UPDATE stops SET ended=NULL,proof=NULL WHERE run=(
                SELECT run FROM deliveries WHERE event=1)""").rowcount != 1:
            raise AssertionError("missing local cessation evidence before injection")
    async with daemon(root, binary) as d:
        await d.check(10, 2, state="stopping", pending=[dict(id=1, revision=1, attempt=0)])
        await d.call("ended", "stopped", 1, text="queue inspected again")
        await d.check(10, 2, state="stopped", pending=[])
        await clean_exit(d.app)


async def startup_contention(root, binary, db):
    db.execute("BEGIN IMMEDIATE")
    async with child(root, binary, "--daemon", "first") as app:
        ready = asyncio.create_task(app.stdout.readline())
        try:
            if (await asyncio.wait([ready], timeout=0.1))[0]:
                raise AssertionError("startup did not wait for intake")
        finally:
            db.rollback()
        if json.loads(await ready)["kind"] != "ready":
            raise AssertionError("startup failed after release")
        await clean_exit(app)


async def large_status(root, binary, db):
    async with daemon(root, binary) as a:
        attempt = await a.claim()
        await a.call("send", "request", 1, attempt)
        data = '"' * 1800
        await a.call("reply", "received", 1, attempt, text=data)
        await a.call("confirm", "confirmed", 1, attempt, text=data)
        await a.call("stop", "admitted", text=data)
        await a.read("saved", 1)
        await a.read("interrupt", 1)
        await a.call("ended", "stopped", 1, attempt, text=data)
        await a.check(reply=data, evidence=data, reason=data, proof=data)
        await a.check(2, state="pending")
        await clean_exit(a.app)
    rx, tx = socket.socketpair()
    with rx, tx:
        tx.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4096)
        app = await asyncio.create_subprocess_exec(binary, "--daemon", "first", cwd=root,
            env={"HOME": str(root)}, stdin=asyncio.subprocess.PIPE, stdout=tx)
        tx.close()
        reader, stream = await asyncio.open_connection(sock=rx)
        try:
            owner = json.loads(await reader.readline())["owner"]
            app.stdin.write(frame(v=1, op="status", id=1, owner=owner, revision=1,
                                  destination="", text="", attempt=0))
            status = json.loads((json.loads(await reader.readline()))["text"])
            if status["proof"] != data:
                raise AssertionError("short status frame")
            app.stdin.close()
            if await app.wait():
                raise AssertionError("unexpected daemon exit")
        finally:
            stream.close()
            if app.returncode is None:
                app.kill()
                await app.wait()


async def large_case(root, binary, db):
    with db:
        db.executemany("""INSERT INTO deliveries(run,source,account,event,case_id,revision,body,principal,audience,received)
            VALUES(?1,'pipe','a',?1,3,?2,'case','owner','private',unixepoch())""",
                       ((i + 10, i) for i in range(2, 2001)))
        db.execute("INSERT INTO runs SELECT run,42,'pending' FROM deliveries WHERE run>10")
        db.execute("INSERT INTO effects SELECT run,'investigate','proposed' FROM deliveries WHERE run>10")
    async with daemon(root, binary) as a:
        await a.call("stop", "admitted", 2010, revision=2000, text="stop all")
        await a.read("saved", 2010)
        revisions = []
        while len(revisions) < 2000:
            cursor = {"after": revisions[-1]} if revisions else {}
            page = json.loads((await a.call("status", "status", 2010, revision=2000, **cursor))["text"])
            if not 1 <= len(page["pending"]) <= 64:
                raise AssertionError("unbounded or empty pending page")
            revisions.extend(entry["revision"] for entry in page["pending"])
        if revisions != list(range(1, 2001)):
            raise AssertionError("missing or duplicate revisions")
        await a.check(2, state="pending")
        await clean_exit(a.app)


async def scenario(binary, *checks):
    with install(binary) as (root, installed):
        async with writer(root, installed) as app:
            await clean_exit(app)
        with closing(sqlite3.connect(root / "broski.db")) as db:
            await seed(root, installed, db)
            for check in checks:
                await check(root, installed, db)


async def run(binary):
    async with asyncio.timeout(20):
        await scenario(binary, interrupted, lost_stop, races, paused_transport, claim_rollback)
        await scenario(binary, case_stop, busy_status)
        await scenario(binary, busy_interrupts)
        await scenario(binary, unsent_revisions)
        await scenario(binary, inconsistent_attempt)
        await scenario(binary, startup_contention, large_status, large_case)
    print("PASS recovery: stop cuts, independent receipt, correction, grant revocation, transport fence")


if __name__ == "__main__":
    exercise_installed(run)
