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
            with closing(sqlite3.connect(directory / "broski.db")) as db, db:
                if db.execute("UPDATE work SET phase=0 WHERE phase=2").rowcount != 1:
                    raise AssertionError("expected a recorded send before injection")
        async with child(directory, installed) as app:
            app.stdin.write(frame(kind="status", id=2))
            line = await app.stdout.readline()
            try:
                check_frame(line, kind="status", id=2, text="hold")
            except AssertionError:
                check_frame(line, kind="status", id=2, text="idle")
                raise LostHold("unknown send reopened as idle")
            await send(app, "receipt", "receipt")
            await send(app, "find", "hit", "FAST")
            await send(app, "find", "miss", "other")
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


async def stalled(binary, *, stop):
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
            if stop:
                await send(app, "stop", "stopped")
                await status(app, "idle")
            await kill(helper)
            await kill(app)
        async with child(directory, installed) as app:
            await status(app, "idle" if stop else "hold")
            await send(app, "completed", "stale", "late")
            await send(app, "wake", "stale")
            await send(app, "message", "duplicate", "slow")
            if not stop:
                await status(app, "hold")
                await send(app, "stop", "stopped")
            await status(app, "idle")
            await clean_exit(app)
        if (directory / "requests").read_bytes() != request:
            raise AssertionError("unexpected recorded requests after stop")


async def revoked(binary):
    marker = "synthetic-private-marker"
    with install(binary) as (directory, installed):
        async with child(directory, installed) as app:
            await send(app, "action", "denied", marker)
            await send(app, "enqueue", "queued", marker)
            await send(app, "find", "hit", marker)
            await send(app, "revoke", "revoked")
            await kill(app)
        async with child(directory, installed) as app:
            for kind, result in (("wake", "stale"), ("find", "denied"),
                                 ("action", "denied"), ("message", "denied")):
                app.stdin.write(frame(kind=kind, text=marker, id=1))
                line = await app.stdout.readline()
                with (directory / "sink").open("ab") as sink:
                    sink.write(line)
                check_frame(line, kind=result, id=1, text="")
            await clean_exit(app)
        if marker.encode() in (directory / "sink").read_bytes():
            raise AssertionError("private marker reached sink")


async def corrupt(binary):
    for fault in ("DELETE FROM receipt", "UPDATE work SET phase=99",
                  "UPDATE receipt SET id=0", "UPDATE work SET revoked=1"):
        with install(binary) as (directory, installed):
            async with child(directory, installed) as app:
                await send(app, "enqueue", "queued", "slow")
                await clean_exit(app)
            with closing(sqlite3.connect(directory / "broski.db")) as db, db:
                db.execute(fault)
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
        await stalled(binary, stop=True)
        await stalled(binary, stop=False)
        await revoked(binary)
        await corrupt(binary)
        await interrupted_commit(binary)
        try:
            await redelivery(binary, lose_hold=True)
        except LostHold:
            print("PASS native SQLite: 100 deliveries, hold, pending, stop, revoke, faults, lost hold detected")
        else:
            raise AssertionError("missed planted loss of hold")


if __name__ == "__main__":
    exercise_installed(run)
