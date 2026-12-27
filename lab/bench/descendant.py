"""Exercise both waited and abandoned children of a benchmark process."""

import os
import sys
import time

pid = os.fork()
if not pid:
    if sys.argv[1] == "leak":
        time.sleep(5)
    else:
        start = time.process_time()
        while time.process_time() - start < 0.1:
            pass
    os._exit(0)
if sys.argv[1] == "wait":
    _, status = os.waitpid(pid, 0)
    sys.exit(os.waitstatus_to_exitcode(status))
