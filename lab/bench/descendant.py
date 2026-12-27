"""Exercise both waited and abandoned children of a benchmark process."""

import os
import signal
import sys
import time
from pathlib import Path

mode = sys.argv[1]
if mode == "terminate":
    Path("group").write_text(str(os.getpgrp()))
    os.kill(os.getppid(), signal.SIGTERM)
    time.sleep(5)
    sys.exit(1)
if mode == "deny":
    try:
        pid = os.fork()
    except PermissionError:
        sys.exit(0)
    if pid:
        os.waitpid(pid, 0)
    sys.exit(1)

ready, notify = os.pipe()
pid = os.fork()
if not pid:
    os.close(ready)
    if mode in ("escape", "leak"):
        if mode == "escape":
            os.setsid()
        os.write(notify, b"1")
        time.sleep(5)
    else:
        start = time.process_time_ns()
        while time.process_time_ns() - start < 100_000_000:
            pass
        print(time.process_time_ns() - start, flush=True)
    os._exit(0)
os.close(notify)
if mode == "wait":
    _, status = os.waitpid(pid, 0)
    print(time.process_time_ns())
    sys.exit(os.waitstatus_to_exitcode(status))
if os.read(ready, 1) != b"1":
    sys.exit(1)
