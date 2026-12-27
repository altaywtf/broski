"""Record one request and wait for an interrupt or EOF."""

import json
import sys

line = sys.stdin.buffer.readline()
request = json.loads(line)
if request["kind"] != "request" or request["destination"] != "private":
    raise AssertionError(request)
with open("sink", "ab") as log:
    log.write(line)
print(json.dumps(dict(kind="accepted", attempt=request["attempt"])), flush=True)
if line := sys.stdin.buffer.readline():
    interrupt = json.loads(line)
    if interrupt["kind"] != "interrupt" or interrupt["attempt"] != request["attempt"]:
        raise AssertionError(interrupt)
