"""Remove exactly the receipt after SIGKILL, keeping the work record intact."""

from contextlib import closing
import sqlite3

with closing(sqlite3.connect("file:broski.db?mode=rw", uri=True)) as db:
    with db:
        if db.execute("DELETE FROM receipt WHERE id=1").rowcount != 1:
            raise RuntimeError("missing receipt before injection")
        if db.execute("SELECT id,body FROM work").fetchall() != [(1, "fast")]:
            raise RuntimeError("lost work during injection")
