"""Record one permitted request. The slow provider waits for termination."""

import json
import sys

name = sys.argv[1]
line = sys.stdin.buffer.readline()
request = json.loads(line)
if request != {"kind": "request", "id": 1, "text": name} or type(request["id"]) is not int:
    raise SystemExit("unexpected worker request")
with open("requests", "xb") as log:
    log.write(line)
print('{"kind":"received","id":1}', flush=True)
if name == "fast":
    print('{"kind":"completed","id":1,"text":"ready"}', flush=True)
if sys.stdin.buffer.readline():
    raise SystemExit("unexpected second request")
