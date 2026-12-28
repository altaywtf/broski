"""Run the receipt model and require a reproducible lost-receipt witness."""

from contextlib import ExitStack, closing
import json
import os
from pathlib import Path
import select
import sqlite3
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
TEAR = HERE / "node_modules/.bin/tear"
WORKER = HERE.parent / "worker.py"


def trial(binary, token="", *, drop=False, model="receipt"):
    args = ["--replay", token, "--twice"] if token else [
        "--seed", "1", "--runs", "1" if drop and model in ("receipt", "intake") else "20"
    ]
    result = subprocess.run(
        ["bun", TEAR, "test", f"{model}.tear.ts", "--json",
         "--plant-bug" if drop else "--fixed", *args],
        cwd=HERE, env={
            "PATH": os.environ["PATH"], "BROSKI": str(binary),
            "WORKER": str(WORKER), "PYTHON": sys.executable,
        },
        stdout=subprocess.PIPE, timeout=90,
    )
    if result.returncode not in (0, 1):
        raise RuntimeError(result.stdout.decode() or f"Tear exit {result.returncode}")
    report = json.loads(result.stdout)
    if report["status"] != ("fail" if result.returncode else "pass"):
        raise RuntimeError(report)
    if token and (report["staleToken"] or not report["identical"]):
        raise RuntimeError("stale or divergent replay")
    failure = report["failure"]
    if failure:
        print(failure["kind"].get("message", failure["kind"]), flush=True)
        witness = token or failure["replayToken"]
        prefix = "" if model == "receipt" else f"{model}:"
        print(f"mise run replay {prefix}{'drop:' if drop else ''}{witness}", flush=True)
    elif result.returncode:
        sys.exit(f"{model} coverage failed: {report.get('coverage')}")
    else:
        print(f"PASS {model}: {report['totalSteps']} steps", flush=True)
    return failure


def lost(failure):
    return (failure and failure["kind"]["kind"] == "assert"
            and failure["kind"]["name"] == "reopened-receipt"
            and failure["kind"]["observed"] == {"kind": "unavailable", "id": 0, "text": ""})


def storage_errors(binary):
    status = b'{"kind":"status","id":2}\n'
    message = b'{"kind":"message","id":1,"text":"fast"}\n'
    for fault in ("read", "write"):
        with tempfile.TemporaryDirectory() as tmp:
            receipt = Path(tmp) / "broski.db"
            if fault == "read":
                receipt.write_text("bad")
            with ExitStack() as stack, subprocess.Popen(
                [binary], cwd=tmp, env={"HOME": tmp},
                stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            ) as app:
                try:
                    if fault == "write":
                        app.stdin.write(status)
                        app.stdin.flush()
                        if not select.select([app.stdout], [], [], 5)[0]:
                            sys.exit("Timeout waiting for initial status")
                        if json.loads(app.stdout.readline()) != {"kind": "status", "id": 2, "text": "idle"}:
                            sys.exit("Expected idle before receipt write")
                        db = stack.enter_context(closing(sqlite3.connect(receipt)))
                        db.execute("BEGIN IMMEDIATE")
                    output, _ = app.communicate(message + status, timeout=5)
                    if app.returncode or list(map(json.loads, output.splitlines())) != [
                        {"kind": "unavailable", "id": 1, "text": ""},
                        {"kind": "status", "id": 2, "text": "unavailable"},
                    ]:
                        sys.exit(f"Unexpected response to receipt {fault} error: {output!r}")
                except (BrokenPipeError, ValueError, subprocess.TimeoutExpired) as error:
                    sys.exit(f"Receipt {fault} check failed: {error}")
                finally:
                    if app.poll() is None:
                        app.kill()


def run(binary, token=""):
    if not TEAR.exists():
        raise RuntimeError("run mise run replay-setup first")
    if not WORKER.is_file() or not os.access(WORKER, os.R_OK):
        raise RuntimeError("missing or unreadable lab/worker.py")
    if not sys.executable or not Path(sys.executable).is_file() or not os.access(sys.executable, os.X_OK):
        raise RuntimeError("Python interpreter unavailable for lab/worker.py")
    subprocess.run(["blood", "build", "-o", binary], cwd=HERE.parents[1], check=True)
    if token:
        model = token.split(":")[0] if token.startswith(("intake:", "recovery:", "deadlines:", "due:", "terminal:", "retrieval:")) else "receipt"
        token = token.removeprefix(model + ":")
        raw = token.removeprefix("drop:")
        if not raw.startswith("tpbt1_"):
            raise ValueError("expected a Tear model token")
        return int(bool(trial(binary, raw, drop=raw != token, model=model)))
    if trial(binary):
        return 1
    for model, assertion in (("intake", "committed-effects"), ("recovery", "unresolved-transport"),
                             ("deadlines", "occurrence-history"), ("due", "authorized-results"),
                             ("terminal", "scoped-stop"), ("retrieval", "current-evidence")):
        if trial(binary, model=model):
            return 1
        fault = trial(binary, model=model, drop=True)
        if not fault or fault["kind"].get("name") != assertion:
            sys.exit(f"Negative control missed {assertion}")
        witness = fault["replayToken"]
        repeat = trial(binary, witness, model=model, drop=True)
        if not repeat or repeat["kind"] != fault["kind"] or trial(binary, witness, model=model):
            sys.exit(f"{assertion} did not reproduce exclusively under fault injection")
    storage_errors(binary)
    failure = trial(binary, drop=True)
    if not lost(failure):
        sys.exit("Negative control missed the lost receipt")
    steps = [step["step"]["op"] for step in failure["steps"]]
    if steps != ["deliver", "restart"] or failure["unshrunkSteps"] <= len(steps):
        sys.exit(f"Expected Tear to shrink to deliver, restart; got {steps}")
    token = failure["replayToken"]
    if not lost(trial(binary, token, drop=True)) or trial(binary, token):
        sys.exit("Lost receipt did not reproduce exclusively under fault injection")
    print("PASS negative control: deliver → restart, receipt lost only under injection")
    return 0


if __name__ == "__main__":
    try:
        with tempfile.TemporaryDirectory(prefix="broski-replay-") as tmp:
            sys.exit(run(Path(tmp) / "broski", *sys.argv[1:]))
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, RuntimeError) as error:
        print(f"UNAVAILABLE: {error}", file=sys.stderr)
        sys.exit(2)
