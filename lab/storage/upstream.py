import json
import sqlite3
import sys


def run(op, sql_text):
    if op == "cut_before":
        return "cut"
    if op == "cut_after":
        db.execute("COMMIT")
        return "cut"
    if op in ("begin", "commit", "rollback"):
        db.execute("BEGIN IMMEDIATE" if op == "begin" else op)
        return "ok"
    if op == "set":
        db.execute("PRAGMA " + sql_text).fetchall()
        return "ok"
    if op in ("mode", "get", "query"):
        [(value,)] = db.execute(("" if op == "query" else "PRAGMA ") + sql_text)
        return value
    db.execute(sql_text)
    return db.execute("SELECT changes()").fetchone()[0]


db = sqlite3.connect("events.db", timeout=0.05, isolation_level=None)
for line in sys.stdin:
    try:
        print(run(**json.loads(line)), flush=True)
    except sqlite3.Error as error:
        print("!" + error.sqlite_errorname, flush=True)
db.close()
