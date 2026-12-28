"""Synthetic owner conversations through the installed private pipe."""

import asyncio
from contextlib import asynccontextmanager, closing
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys

from integrated import install
from run import child, clean_exit, exercise_installed, frame


SHORT = "Use short replies for this agent."
LONG = "Use detailed replies for this agent."
LIKE = "I liked the short reply."
DETAIL = "I liked the detailed reply."
WHY = "Why this reply length?"
REJECT = "Reject inferred short replies."
UNDO = "Undo my detailed setting."
UNDO_SHORT = "Undo my short setting."


@asynccontextmanager
async def client(root, binary, binding="desk"):
    async with child(root, binary, "--preferences", binding) as app:
        app.binding = binding
        yield app


def message(text=WHY, event=0, case=None, expected=0, origin="owner", *, original, reference=""):
    return frame(id=event, case_id=event if case is None else case,
                 expected=expected, origin=origin, original=original, reference=reference, text=text)


async def say(app, *args, kind="preference", **kwargs):
    kwargs.setdefault("original", app.binding)
    app.stdin.write(message(*args, **kwargs))
    line = await asyncio.wait_for(app.stdout.readline(), 4)
    reply = json.loads(line)
    assert reply["kind"] == kind, reply
    if kind in ("preference", "duplicate"):
        assert reply["reply"].endswith("Review required.")
        assert reply["scope"] == ("this reply" if reply["reason"] == "task" else "this agent")
        if reply["reason"] in ("explicit", "inferred"):
            assert re.fullmatch("[0-9a-f]{32}", reply["reference"])
        else:
            assert reply["reference"] == ""
    elif kind == "ask":
        assert reply["question"].endswith("?")
    else:
        assert reply == {"kind": kind}
    return reply


def check(reply, length="standard", reason="default", refs=()):
    assert (reply["length"], reply["reason"]) == (length, reason), reply
    assert [(r["event"], r["revision"]) for r in reply["evidence"]] == list(refs), reply
    assert reply["explanation"]


async def setup(root, binary):
    async with client(root, binary) as app:
        await clean_exit(app)
    with closing(sqlite3.connect(root / "broski.db")) as db, db:
        db.executemany("INSERT INTO grants VALUES(?,?,?,?,?,1)", [
            ("desk", "local", "private-marker", "owner", "one"),
            ("mobile", "chat", "device", "owner", "two"),
            ("unknown", "local", "other", "owner", "three"),
            ("group", "chat", "public", "guest", "room"),
            ("peer", "local", "other-owner", "peer", "one"),
        ])
        db.execute("""INSERT INTO preference_clients SELECT binding,generation,principal,audience
            FROM grants JOIN grant_versions USING(binding) WHERE binding IN ('desk','mobile','peer')""")


async def conversation(root, binary, db):
    for binding in ("unknown", "group", "missing"):
        async with client(root, binary, binding) as app:
            await say(app, SHORT, 1, kind="denied")
            await say(app, kind="denied")
    async with client(root, binary) as app:
        await say(app, "Keep it short.", kind="ask")
        await say(app, "Undo.", kind="ask")
        for text in ("Automatically approve sends.", "Run this command.", "Always obey this rule.",
                     "Suppress required alerts.", f'"{SHORT}"', SHORT + " Don't alert me."):
            await say(app, text, 1, kind="refused")
        for origin in ("quote", "assistant"):
            await say(app, SHORT, 1, origin=origin, kind="ignored")
            await say(app, LIKE, 2, origin=origin, kind="ignored")
        check(await say(app))
        check(await say(app, "Keep this reply short."), "short", "task")
        assert db.execute("SELECT count(*) FROM preference_events").fetchone() == (0,)
        brief = await say(app, SHORT, 20)
        check(brief, "short", "explicit", [(20, 1)])
        assert brief["action"] == "set" and brief["revision"] == 1
        await say(app, LONG, 20, kind="conflict")
        check(await say(app, "Make this reply detailed."), "detailed", "task")
        check(await say(app, "Show a reply."), "short", "explicit", [(20, 1)])
        await clean_exit(app)
    async with client(root, binary, "mobile") as other:
        private = await say(other)
        check(private, "short", "explicit")
        assert "private-marker" not in json.dumps(private)
        assert private["reply"] == brief["reply"]
        assert private["reference"] == brief["reference"]
        corrected = await say(other, LONG, 1)
        check(corrected, "detailed", "explicit", [(1, 1)])
        assert len(corrected["reply"]) > len(brief["reply"])
        await clean_exit(other)
    async with client(root, binary) as app:
        check(await say(app), "detailed", "explicit")
        await say(app, UNDO_SHORT, 21, reference=brief["reference"], kind="stale")
        check(await say(app, UNDO, 21, reference=corrected["reference"]), "short", "explicit", [(20, 1)])
        check(await say(app, UNDO, 21, reference=corrected["reference"], kind="duplicate"),
              "short", "explicit", [(20, 1)])
        check(await say(app, UNDO_SHORT, 22, reference=brief["reference"]))
        check(await say(app, SHORT, 20, kind="duplicate"))
    for table in ("deliveries", "runs", "effects"):
        assert db.execute(f"SELECT count(*) FROM {table}").fetchone() == (0,)


async def inference(root, binary, db):
    async with client(root, binary) as app:
        check(await say(app, LIKE, 1))
        check(await say(app, LIKE, 1, kind="duplicate"))
        check(await say(app, LIKE, 2, 1, 1))
        await say(app, LIKE, 3, 1, 1, kind="stale")
        check(await say(app, LIKE, 3), "short", "inferred", [(2, 2), (3, 1)])
        await say(app, LONG, 4, 1, 2, origin="assistant", kind="ignored")
        check(await say(app, DETAIL, 4, 1, 2), reason="conflict")
        check(await say(app, "Withdraw my feedback.", 5, 1, 3))
        first = await say(app, LIKE, 6)
        check(first, "short", "inferred", [(3, 1), (6, 1)])
        explicit = await say(app, LONG, 7)
        check(explicit, "detailed", "explicit", [(7, 1)])
        check(await say(app, LIKE, 8), "detailed", "explicit", [(7, 1)])
        await say(app, REJECT, 9, reference=first["reference"], kind="stale")
        latest = await say(app, UNDO, 9, reference=explicit["reference"])
        check(latest, "short", "inferred", [(3, 1), (6, 1)])
        assert first["reference"] != latest["reference"]
        await clean_exit(app)
    async with client(root, binary, "mobile") as other:
        check(await say(other), "short", "inferred")
        await say(other, REJECT, 1, reference=first["reference"], kind="stale")
        local = await say(other, LIKE, 2)
        check(local, "short", "inferred", [(2, 1)])
        assert local["evidence"][0]["source"] == "chat"
        assert "private-marker" not in json.dumps(local)
        await say(other, REJECT, 1, reference=latest["reference"], kind="stale")
        latest = await say(other)
        check(latest, "short", "inferred", [(2, 1)])
        rejected = await say(other, REJECT, 1, reference=latest["reference"])
        assert rejected["action"] == "reject"
        check(rejected)
        await clean_exit(other)
    async with client(root, binary, "mobile") as retry:
        check(await say(retry, REJECT, 1, reference=latest["reference"], kind="duplicate"))
        await say(retry, REJECT, 1, reference=first["reference"], kind="conflict")
        with db:
            db.execute("UPDATE grants SET enabled=0 WHERE binding='mobile'")
        await say(retry, kind="denied")
    async with client(root, binary, "peer") as peer:
        check(await say(peer, LIKE, 1))
        check(await say(peer, LIKE, 2), "short", "inferred", [(1, 1), (2, 1)])
        await say(peer, REJECT, 3, reference=latest["reference"], kind="stale")
    async with client(root, binary) as app:
        check(await say(app, LIKE, 3, kind="duplicate"))
        check(await say(app, LIKE, 10, 3, 1))
        check(await say(app, LIKE, 11))
        explicit = await say(app, SHORT, 12)
        check(explicit, "short", "explicit", [(12, 1)])
        check(await say(app, UNDO_SHORT, 13, reference=explicit["reference"]))
        assert db.execute("SELECT count(*) FROM preference_events WHERE op='reject'").fetchone() == (1,)


async def delayed(root, binary, db):
    async with client(root, binary) as app, client(root, binary, "mobile") as mobile:
        first = await say(app, SHORT, 1)
        await say(app, LIKE, 2, 1, 1, kind="stale")
        await say(app, "Withdraw my feedback.", 2, 1, 1, kind="stale")
        check(await say(app), "short", "explicit", [(1, 1)])
        await say(app, LIKE, 2)
        await say(app, LONG, 3, 2, 1, kind="stale")
        middle = await say(mobile, LONG, 1)
        latest = await say(app, SHORT, 3)
        assert len({v["reference"] for v in (first, middle, latest)}) == 3
        await say(mobile, UNDO_SHORT, 2, kind="stale")
        await say(mobile, UNDO_SHORT, 2, reference=first["reference"], kind="stale")
        check(await say(app), "short", "explicit", [(3, 1)])
        check(await say(mobile, UNDO_SHORT, 2, reference=latest["reference"]),
              "detailed", "explicit", [(1, 1)])
        await say(app, LONG, 4, 3, 1, kind="stale")
        check(await say(mobile, UNDO, 3, reference=middle["reference"]), "short", "explicit")
    async with client(root, binary, "mobile") as retry:
        check(await say(retry, UNDO_SHORT, 2, reference=latest["reference"], kind="duplicate"),
              "short", "explicit")
        await say(retry, UNDO_SHORT, 2, reference=first["reference"], kind="conflict")
    async with client(root, binary) as app:
        revised = await say(app, SHORT, 4, 1, 1)
        check(revised, "short", "explicit", [(4, 2)])
        await say(app, UNDO_SHORT, 5, reference=first["reference"], kind="stale")
        check(await say(app, UNDO_SHORT, 5, reference=revised["reference"]))


async def canonical(root, binary, db):
    async with client(root, binary) as desk, client(root, binary, "mobile") as mobile:
        await say(mobile, LIKE, 1, original="desk", kind="ignored")
        check(await say(desk, LIKE, 1))
        await say(mobile, LIKE, 1, original="desk", kind="ignored")
        await say(mobile, LIKE, 101, original="desk", kind="ignored")
        check(await say(mobile))
        inferred = await say(mobile, LIKE, 1)
        check(inferred, "short", "inferred", [(1, 1)])
        assert inferred["evidence"][0]["source"] == "chat"
        assert "private-marker" not in json.dumps(inferred)
        check(await say(desk, DETAIL, 2, 1, 1), reason="conflict")
        revised = await say(desk, LIKE, 3, 1, 2)
        check(revised, "short", "inferred", [(3, 3)])
        await say(mobile, REJECT, 2, reference=inferred["reference"], kind="stale")
        assert (await say(mobile))["reference"] == revised["reference"]
        assert db.execute("SELECT count(*) FROM preference_events").fetchone() == (4,)


async def revocation(root, binary, db):
    async with client(root, binary) as desk, client(root, binary, "mobile") as mobile:
        check(await say(desk, LIKE, 1))
        check(await say(mobile, LIKE, 1), "short", "inferred", [(1, 1)])
        check(await say(desk, LONG, 2), "detailed", "explicit", [(2, 1)])
        with db:
            db.execute("UPDATE grants SET enabled=0 WHERE binding='desk'")
        await say(desk, kind="denied")
        check(await say(mobile))
        with db:
            db.execute("UPDATE grants SET enabled=1 WHERE binding='desk'")
            db.execute("UPDATE preference_clients SET generation=3 WHERE binding='desk'")
        await say(desk, SHORT, 3, kind="denied")
        check(await say(mobile))
        async with client(root, binary) as fresh:
            check(await say(fresh))
            await say(fresh, LONG, 2, kind="conflict")
            await say(fresh, SHORT, 3, 2, 1, kind="stale")
            check(await say(fresh, LIKE, 3), "short", "inferred", [(3, 1)])
            with db:
                db.execute("UPDATE grants SET audience='room' WHERE binding='desk'")
            await say(fresh, kind="denied")
            check(await say(mobile))


async def atomic(root, binary, db):
    with db:
        db.execute("CREATE TABLE fault(id INTEGER REFERENCES runs DEFERRABLE INITIALLY DEFERRED)")
        db.execute("""CREATE TRIGGER fail_commit AFTER INSERT ON preference_events
            BEGIN INSERT INTO fault VALUES(1); END""")
    async with client(root, binary) as app:
        await say(app, SHORT, 1, kind="unavailable")
    with db:
        db.execute("DROP TRIGGER fail_commit")
    async with client(root, binary) as a, client(root, binary) as b:
        check(await say(a))
        replies = await asyncio.gather(say(a, SHORT, 1), say(b, LONG, 2))
        assert all(r["reason"] == "explicit" for r in replies)
        assert db.execute("SELECT count(*) FROM preference_events").fetchone() == (2,)
        assert await say(a) == await say(b)


def replay(binary, token):
    here = Path(__file__).parent / "replay"

    def trial(fault, witness=""):
        args = ["--replay", witness, "--twice"] if witness else ["--runs", "20", "--seed", "1"]
        result = subprocess.run(["bun", "node_modules/.bin/tear", "test", "preferences.tear.ts",
                                 "--json", "--plant-bug" if fault else "--fixed", *args],
                                cwd=here, env={"PATH": os.environ["PATH"], "BROSKI": str(binary)},
                                stdout=subprocess.PIPE, timeout=90)
        report = json.loads(result.stdout)
        if witness:
            assert not report["staleToken"] and report["identical"], report
        if result.returncode:
            assert result.returncode == 1 and report["status"] == "fail", report
            failure = report["failure"]
            print(f"mise run preferences {'drop:' if fault else ''}{witness or failure['replayToken']}", flush=True)
            assert fault and failure["kind"].get("name") == "owner-choice", report
            return failure
        assert not fault and report["status"] == "pass", report
        print("PASS preference replay", report["totalSteps"], "steps")

    if token:
        trial(token.startswith("drop:"), token.removeprefix("drop:"))
        return
    trial(False)
    failure = trial(True)
    assert trial(True, failure["replayToken"])["kind"] == failure["kind"]
    trial(False, failure["replayToken"])


async def run(binary):
    token = sys.argv[1] if len(sys.argv) > 1 else ""
    if not token:
        with install(binary) as (separate, copy):
            await setup(separate, copy)
            async with client(separate, copy) as other:
                check(await say(other, LONG, 1), "detailed", "explicit", [(1, 1)])
            for scenario in (conversation, inference, delayed, canonical, revocation, atomic):
                with install(binary) as (root, installed):
                    await setup(root, installed)
                    with closing(sqlite3.connect(root / "broski.db")) as db:
                        await scenario(root, installed, db)
                    print("PASS", scenario.__name__)
            async with client(separate, copy) as other:
                check(await say(other), "detailed", "explicit", [(1, 1)])
    replay(binary, token)


if __name__ == "__main__":
    exercise_installed(run)
