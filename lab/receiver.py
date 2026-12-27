"""Record one request and wait for an interrupt or EOF."""

import json
import os
import sys

def ledger():
    outcomes = {}
    for raw in sys.stdin.buffer:
        frame = json.loads(raw)
        key = tuple(frame[k] for k in ("instance", "owner", "attempt", "id", "revision"))
        if frame["kind"] == "request":
            assert frame["destination"] == "private" and key not in outcomes, frame
            outcome = "recorded"
        elif frame["kind"] == "seal" and key not in outcomes:
            outcome = "absent"
        else:
            assert frame["kind"] == "inspect" and key in outcomes, frame
            print(json.dumps(outcomes[key]), flush=True)
            continue
        evidence = {"kind": outcome, "identity": key, "proof": f"{outcome}-{os.urandom(16).hex()}"}
        with open("sink" if outcome == "recorded" else "sealed", "ab") as log:
            log.write(raw)
            log.flush()
            os.fsync(log.fileno())
        with open("evidence", "a") as log:
            print(json.dumps(evidence), file=log, flush=True)
            os.fsync(log.fileno())
        outcomes[key] = evidence
        print(json.dumps(evidence), flush=True)


if sys.argv[1:] == ["--ledger"]:
    ledger()
    sys.exit(0)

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
