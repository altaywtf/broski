"""Exercise the native process, SQLite and recording worker across crash cuts."""

import asyncio
from contextlib import closing, contextmanager
from pathlib import Path
import shutil
import sqlite3
import sys
import tempfile

from run import ROOT, check_frame, child, clean_exit, exercise_installed, expect, frame, kill


@contextmanager
def install(binary):
    with tempfile.TemporaryDirectory(prefix="broski-native-") as tmp:
        directory = Path(tmp)
        yield directory, shutil.copy2(binary, directory)


async def send(app, kind, expected, text="", answer="", id=1):
    app.stdin.write(frame(kind=kind, id=id, text=text))
    return await expect(app, kind=expected, id=id, text=answer)


async def status(app, state):
    await send(app, "status", "status", answer=state, id=2)


def worker(directory, mode):
    return child(directory, sys.executable, "-I", ROOT / "lab/worker.py", mode)


class LostHold(AssertionError):
    pass


def erase_hold(directory):
    with closing(sqlite3.connect(directory / "broski.db")) as db, db:
        if db.execute("UPDATE work SET phase=0 WHERE phase=2").rowcount != 1:
            raise AssertionError("expected a recorded send before injection")


async def require_hold(app):
    app.stdin.write(frame(kind="status", id=2))
    line = await app.stdout.readline()
    try:
        check_frame(line, kind="status", id=2, text="hold")
    except AssertionError:
        check_frame(line, kind="status", id=2, text="idle")
        raise LostHold("unknown send reopened as idle")


async def redelivery(binary, *, lose_hold=False):
    with install(binary) as (directory, installed):
        async with child(directory, installed) as app, worker(directory, "fast") as helper:
            request = await send(app, "message", "request", "fast", "fast")
            helper.stdin.write(request)
            await expect(helper, kind="received", id=1)
            late = await expect(helper, kind="completed", id=1, text="ready")
            await kill(app)
            await clean_exit(helper)

        if lose_hold:
            erase_hold(directory)
        async with child(directory, installed) as app:
            await require_hold(app)
            await send(app, "receipt", "receipt")
            await send(app, "find", "hit", "FAST", id=7)
            await send(app, "find", "miss", "other", id=8)
            app.stdin.write(frame(kind="receipt", id=9))
            await expect(app, kind="receipt", id=1, text="")
            for _ in range(99):
                await send(app, "message", "duplicate", "fast")
            await send(app, "message", "busy", "next", id=2)
            await send(app, "wake", "stale")
            app.stdin.write(late)
            await expect(app, kind="stale", id=1, text="")
            await status(app, "hold")
            await clean_exit(app)
        if (directory / "requests").read_bytes() != request:
            raise AssertionError("unexpected recorded requests after redelivery")
        with closing(sqlite3.connect(directory / "broski.db")) as db:
            if db.execute("SELECT id FROM receipt").fetchall() != [(1,)]:
                raise AssertionError("expected a single durable receipt")


async def stalled(binary, *, event, lose_hold=False):
    with install(binary) as (directory, installed):
        async with child(directory, installed) as app:
            await send(app, "enqueue", "queued", "slow")
            await kill(app)
        async with child(directory, installed) as app, worker(directory, "slow") as helper:
            await status(app, "pending")
            await send(app, "receipt", "receipt")
            await send(app, "message", "duplicate", "slow")
            request = await send(app, "wake", "request", answer="slow")
            helper.stdin.write(request)
            await expect(helper, kind="received", id=1)
            await status(app, "waiting")
            if event:
                await send(app, event, "hold")
                await status(app, "hold")
                await send(app, "completed", "stale", "late")
                await send(app, "message", "busy", "next", id=2)
                if helper.returncode is not None:
                    raise AssertionError("helper exited before the driver killed it")
            await kill(helper)
            await kill(app)
        if lose_hold:
            erase_hold(directory)
        async with child(directory, installed) as app:
            await require_hold(app)
            await send(app, "completed", "stale", "late")
            await send(app, "wake", "stale")
            await send(app, "message", "duplicate", "slow")
            await send(app, "stop", "hold")
            await send(app, "disconnected", "hold")
            await send(app, "killed", "stale", id=2)
            await status(app, "hold")
            await kill(app)
        async with child(directory, installed) as app:
            await status(app, "hold")
            await send(app, "killed", "stopped")
            await status(app, "idle")
            await kill(app)
        async with child(directory, installed) as app:
            await send(app, "killed", "stale")
            await send(app, "completed", "stale", "late")
            await status(app, "idle")
            await clean_exit(app)
        if (directory / "requests").read_bytes() != request:
            raise AssertionError("unexpected recorded requests after stop")


async def pending_stop(binary):
    with install(binary) as (directory, installed):
        async with child(directory, installed) as app:
            await send(app, "enqueue", "queued", "slow")
            await send(app, "killed", "stale")
            await send(app, "disconnected", "stale")
            await status(app, "pending")
            await send(app, "stop", "stopped")
            await kill(app)
        async with child(directory, installed) as app:
            await status(app, "idle")
            await send(app, "wake", "stale")
            await send(app, "message", "duplicate", "slow")
            await clean_exit(app)


async def identifiers(binary):
    maximum = 2**63 - 1
    with install(binary) as (directory, installed):
        async with child(directory, installed) as app:
            app.stdin.write(frame(kind="message", id=-1, text="slow"))
            await expect(app, kind="invalid")
            for value in (maximum + 1, 2**64 - 1):
                await send(app, "message", "invalid", "slow", id=value)
                await send(app, "enqueue", "invalid", "slow", id=value)
                await send(app, "revoke", "invalid", id=value)
            await status(app, "idle")
            await send(app, "message", "request", "slow", "slow", id=maximum)
            await kill(app)
        async with child(directory, installed) as app:
            await send(app, "receipt", "receipt", id=maximum)
            await status(app, "hold")
            await clean_exit(app)


async def revoked(binary, *, dispatched):
    marker = "synthetic-private-marker"
    with install(binary) as (directory, installed):
        with (directory / "sink").open("xb") as sink:
            async def record(app, kind, result, answer=""):
                app.stdin.write(frame(kind=kind, text=marker, id=1))
                line = await app.stdout.readline()
                sink.write(line)
                check_frame(line, kind=result, id=1, text=answer)

            async with child(directory, installed) as app:
                await send(app, "action", "denied", marker)
                if dispatched:
                    await send(app, "message", "request", "slow", "slow")
                else:
                    await send(app, "enqueue", "queued", marker)
                    await send(app, "find", "hit", marker)
                await record(app, "revoke", "revoked")
                await record(app, "completed", "stale")
                await record(app, "status", "status", "hold" if dispatched else "idle")
                await kill(app)
            async with child(directory, installed) as app:
                await record(app, "status", "status", "hold" if dispatched else "idle")
                for kind, result in (("completed", "stale"), ("wake", "stale"), ("find", "denied"),
                                     ("action", "denied"), ("message", "denied")):
                    await record(app, kind, result)
                await clean_exit(app)
        if marker.encode() in (directory / "sink").read_bytes():
            raise AssertionError("private marker reached sink")


async def damaged_database(binary, *, empty_schema):
    with install(binary) as (directory, installed):
        async with child(directory, installed) as app:
            await send(app, "enqueue", "queued", "slow")
            await send(app, "revoke", "revoked")
            await clean_exit(app)
        path = directory / "broski.db"
        path.write_bytes(b"")
        if empty_schema:
            with closing(sqlite3.connect(path)) as db:
                db.execute("VACUUM")
            if not path.stat().st_size:
                raise AssertionError("expected an initialized SQLite header")
        async with child(directory, installed) as app:
            await status(app, "unavailable")
            await send(app, "message", "unavailable", "slow")
            await clean_exit(app)


async def corrupt(binary):
    for fault in ("DELETE FROM receipt", "UPDATE work SET phase=99",
                  "UPDATE receipt SET id=0", "UPDATE work SET revoked=1",
                  "UPDATE work SET id=-1; UPDATE receipt SET id=-1"):
        with install(binary) as (directory, installed):
            async with child(directory, installed) as app:
                await send(app, "enqueue", "queued", "slow")
                await clean_exit(app)
            with closing(sqlite3.connect(directory / "broski.db")) as db, db:
                db.executescript(fault)
            async with child(directory, installed) as app:
                await status(app, "unavailable")
                await send(app, "message", "unavailable", "slow")
                await send(app, "wake", "unavailable")
                await clean_exit(app)


async def interrupted_commit(binary):
    with install(binary) as (directory, installed):
        async with child(directory, installed) as app:
            await status(app, "idle")
            with closing(sqlite3.connect(directory / "broski.db")) as db:
                db.execute("""CREATE TRIGGER interrupt BEFORE UPDATE ON work WHEN new.phase=2
                              BEGIN SELECT RAISE(ABORT, 'dispatch failed'); END""")
            await send(app, "message", "unavailable", "slow")
            await status(app, "unavailable")
            await kill(app)
        async with child(directory, installed) as app:
            await status(app, "pending")
            await send(app, "receipt", "receipt")
            await send(app, "find", "hit", "slow")
            await clean_exit(app)


async def run(binary):
    async with asyncio.timeout(20):
        await redelivery(binary)
        for event in ("stop", "disconnected", None):
            await stalled(binary, event=event)
        await pending_stop(binary)
        await identifiers(binary)
        for dispatched in (False, True):
            await revoked(binary, dispatched=dispatched)
        for empty in (False, True):
            await damaged_database(binary, empty_schema=empty)
        await corrupt(binary)
        await interrupted_commit(binary)
        for event in ("stop", "disconnected", None):
            try:
                if event:
                    await stalled(binary, event=event, lose_hold=True)
                else:
                    await redelivery(binary, lose_hold=True)
            except LostHold:
                continue
            raise AssertionError(f"missed planted loss of hold after {event or 'redelivery'}")
        print("PASS native SQLite: 100 deliveries, pending, stop, revoke, IDs, storage faults, 3 lost holds detected")


if __name__ == "__main__":
    exercise_installed(run)
