"""Check the installed daemon against independent zoneinfo and SQLite observations."""

import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
import json
from time import monotonic_ns, time
from zoneinfo import ZoneInfo

from coordination import EVENT
from recovery import Client, scenario
from run import child, clean_exit, exercise_installed, frame, kill


ZONE = "Australia/Lord_Howe"
BASE = 1775313900
DAY = 86400


def civil(local):
    return int(local.replace(tzinfo=timezone.utc).timestamp())


def instants(local):
    zone = ZoneInfo(ZONE)
    values = {int(local.replace(tzinfo=zone, fold=f).timestamp()) for f in (0, 1)}
    return sorted(t for t in values if datetime.fromtimestamp(t, zone).replace(tzinfo=None) == local)


class ClockClient(Client):
    async def clock(self, now, kind="clock"):
        self.app.stdin.write(frame(v=1, op="clock", owner=self.owner, now=now))
        await self.read(kind, 0)

    async def schedule(self, event, local, period=0, revision=1, zone="Etc/UTC", kind="scheduled"):
        self.app.stdin.write(frame(v=1, op="schedule", owner=self.owner, id=event, revision=revision,
                                   zone=zone, local=local, period=period, text=EVENT["text"]))
        await self.read(kind, event)

    async def timer(self, event, revision=1):
        return json.loads((await self.call("schedule_status", "schedule_status", event, revision=revision))["text"])

    async def wake(self, event, revision=1, kind="queued"):
        if kind != "queued":
            return await self.call("schedule_wake", kind, event, revision=revision)
        self.app.stdin.write(frame(v=1, op="schedule_wake", owner=self.owner, id=event, revision=revision,
                                   attempt=0, destination="", text=""))
        result = json.loads(await self.app.stdout.readline())
        if result["kind"] != "queued" or result["id"] >= 0 or result["case_id"] != -event:
            raise AssertionError(result)
        return result["id"]


@asynccontextmanager
async def daemon(root, binary, *, live=False):
    async with child(root, binary, "--daemon" if live else "--daemon-test", "first") as app:
        ready = json.loads(await app.stdout.readline())
        if ready["kind"] != "ready":
            raise AssertionError(ready)
        yield ClockClient(app, ready["owner"], ready["instance"])


def occurrences(db, event):
    return db.execute("""
        SELECT o.revision,o.intended,o.civil,o.zone,d.event
        FROM occurrences o JOIN schedules s USING(slot) JOIN deliveries d ON d.run=o.run
        JOIN runs r ON r.run=o.run JOIN effects e ON e.run=o.run
        WHERE s.schedule=? AND s.account='a' AND r.due=o.intended AND d.case_id=-s.schedule
        ORDER BY o.run
    """, (event,)).fetchall()


async def zones(root, binary, db):
    fold = datetime(2026, 4, 5, 1, 45)
    gap = datetime(2026, 10, 4, 2, 15)
    if instants(fold) != [BASE, BASE + 1800] or instants(gap):
        raise AssertionError("zoneinfo differs from the Lord Howe fixture")
    shifted, = instants(gap + timedelta(minutes=30))
    tomorrow, = instants(gap + timedelta(days=1))
    async with daemon(root, binary) as a:
        await a.schedule(8, BASE, zone="Missing/Zone", kind="zone_error")
        await a.schedule(8, BASE, zone="../UTC", kind="zone_error")
        if db.execute("SELECT count(*) FROM schedules").fetchone() != (0,):
            raise AssertionError("invalid zone silently scheduled")
        await a.schedule(1, civil(fold), zone=ZONE)
        await a.schedule(2, civil(gap - timedelta(days=1)), DAY, zone=ZONE)
        await a.schedule(3, civil(fold - timedelta(days=10)), DAY, zone=ZONE)
        await a.clock(BASE - 1)
        await a.wake(1, kind="idle")
        await kill(a.app)
    async with daemon(root, binary) as b:
        await b.clock(BASE)
        first = await b.wake(1)
        await b.clock(BASE + 1200)
        daily = await b.wake(3)
        if occurrences(db, 3) != [(1, BASE, civil(fold), ZONE, daily)]:
            raise AssertionError("second fold coalesced to yesterday")
        await b.wake(3, kind="idle")
        for now in (BASE + 1800, BASE - DAY, BASE + 10 * DAY):
            await b.clock(now)
            await b.wake(1, kind="idle")
        await b.clock(shifted)
        second = await b.wake(2)
        await b.wake(2, kind="idle")
        timer = await b.timer(2)
        if (timer["due"], timer["local"]) != (tomorrow, civil(gap) + DAY):
            raise AssertionError(timer)
        if occurrences(db, 1) != [(1, BASE, civil(fold), ZONE, first)] or occurrences(db, 2) != [
            (1, shifted, civil(gap), ZONE, second)
        ]:
            raise AssertionError("wrong intended local date or deadline")
        await clean_exit(b.app)


async def sleep_edit(root, binary, db):
    async with daemon(root, binary) as a:
        await a.schedule(1, BASE, 60)
        await a.schedule(2, BASE + 1)
        await a.schedule(3, BASE + 2)
        await a.schedule(3, BASE + 900, revision=2)
        await a.schedule(3, BASE + 5, revision=2, kind="stale")
        await kill(a.app)
    async with daemon(root, binary) as b:
        await b.clock(BASE + 610)
        await b.wake(3, kind="stale")
        await b.wake(3, 2, "idle")
        event = await b.wake(1)
        once = await b.wake(2)
        await b.wake(1, kind="idle")
        await b.check(event, effect="proposed", case_id=-1)
        await b.check(1, case_id=1)
        await b.call("claim", "stale", event, 1)
        attempt = await b.claim(event)
        await b.schedule(1, BASE + 700, 60, revision=2)
        await b.call("send", "stale", event, attempt)
        await kill(b.app)
    async with daemon(root, binary) as c:
        await c.clock(BASE + 900)
        await c.wake(1, kind="stale")
        await c.wake(2, kind="idle")
        await c.wake(3, 2)
        changed = await c.wake(1, 2)
        await c.clock(BASE - DAY)
        await c.wake(1, 2, "idle")
        await c.clock(BASE + 900)
        await c.wake(1, 2, "idle")
        await clean_exit(c.app)
    if occurrences(db, 1) != [(1, BASE + 600, BASE + 600, "Etc/UTC", event),
                               (2, BASE + 880, BASE + 880, "Etc/UTC", changed)]:
        raise AssertionError(occurrences(db, 1))
    if occurrences(db, 2) != [(1, BASE + 1, BASE + 1, "Etc/UTC", once)] or len(occurrences(db, 3)) != 1:
        raise AssertionError("lost one-time commitment or ran an obsolete revision")


async def authority(root, binary, db):
    async with daemon(root, binary) as a:
        await a.schedule(1, BASE, 60)
        await a.schedule(2, BASE + 1)
        await a.clock(BASE)
        event = await a.wake(1)
        attempt = await a.claim(event)
        await a.call("send", "request", event, attempt)
        await kill(a.app)
    async with daemon(root, binary) as b:
        await b.clock(BASE + 600)
        await b.wake(1, kind="hold")
        await b.schedule(1, BASE, 60, revision=2)
        await b.wake(1, 2, "hold")
        await b.wake(2)
        await b.check(event, effect="uncertain", next="receiver")
        await b.call("send", "stale", event, attempt)
        await b.call("confirm", "confirmed", event, attempt, text="receiver proof")
        fresh = await b.wake(1, 2)
        await b.call("stop", "admitted", fresh, revision=2, text="cancel reminders")
        await b.read("saved", fresh)
        await b.read("interrupt", event)
        await b.clock(BASE + 900)
        await b.wake(1, 2, "idle")
        await b.schedule(3, BASE)
        with db:
            db.execute("UPDATE schedules SET zone='Missing/Zone' WHERE schedule=3")
        await b.wake(3, kind="zone_error")
        if (await b.timer(3))["state"] != "zone_error":
            raise AssertionError("missing zone silently changed the deadline")
        await b.schedule(3, BASE, revision=2)
        with db:
            db.execute("UPDATE grants SET enabled=0")
        await b.wake(3, 2, "denied")
        await b.schedule(4, BASE, kind="denied")
        await clean_exit(b.app)
    if len(occurrences(db, 1)) != 2 or occurrences(db, 3):
        raise AssertionError("wake renewed authority")


async def atomic(root, binary, db):
    async with daemon(root, binary) as a:
        await a.schedule(1, BASE)
        await a.clock(BASE)
        db.executescript("""CREATE TRIGGER fail_cursor BEFORE UPDATE OF cursor ON schedules
                         BEGIN SELECT RAISE(ABORT,'lost cursor'); END;""")
        await a.wake(1, kind="unavailable")
        await clean_exit(a.app)
    if any(db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] != count for table, count in (
        ("deliveries", 9), ("runs", 9), ("effects", 9), ("occurrences", 0)
    )) or db.execute("SELECT cursor,latest,serial FROM schedules").fetchone() != (None, None, 0):
        raise AssertionError("cursor failure leaked partial work")
    db.execute("DROP TRIGGER fail_cursor")
    async with daemon(root, binary) as b:
        await b.clock(BASE)
        await b.wake(1)
        await clean_exit(b.app)


async def live_loop(root, binary, db):
    now = int(time())
    async with daemon(root, binary) as a:
        for i in range(1, 33):
            await a.schedule(i, now - 60)
        await a.schedule(33, now + 2)
        await clean_exit(a.app)
    async with daemon(root, binary, live=True) as b:
        await b.clock(now + DAY, "invalid")
        start = monotonic_ns()
        await b.call("stop", "admitted", 1, text="control before catch-up")
        admitted = monotonic_ns()
        await b.read("saved", 1)
        saved = monotonic_ns()
        remaining = db.execute("SELECT count(*) FROM schedules WHERE schedule<=32 AND cursor IS NULL").fetchone()[0]
        print(f"Live stop ms: admitted {(admitted-start)/1e6:.3f}, saved {(saved-start)/1e6:.3f}, "
              f"{remaining} overdue schedules left")
        async with asyncio.timeout(6):
            while db.execute("SELECT count(*) FROM occurrences").fetchone()[0] < 33:
                await asyncio.sleep(0.02)
        await b.check(1, state="stopping")
        await clean_exit(b.app)
    if db.execute("SELECT count(*) FROM attempts").fetchone()[0]:
        raise AssertionError("idle wake dispatched a model call")
    if db.execute("SELECT count(*) FROM occurrences o JOIN deliveries d USING(run) WHERE d.received<o.intended").fetchone()[0]:
        raise AssertionError("early wake")


async def run(binary):
    async with asyncio.timeout(25):
        for check in (zones, sleep_edit, authority, atomic, live_loop):
            await scenario(binary, check)
            print(f"PASS deadlines: {check.__name__}", flush=True)


if __name__ == "__main__":
    exercise_installed(run)
