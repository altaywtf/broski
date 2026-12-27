"""Run the receipt model and require a reproducible lost-receipt witness."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
TEAR = HERE / "node_modules/.bin/tear"
WORKER = HERE.parent / "worker.py"


def trial(binary, token="", *, drop=False):
    args = ["--replay", token, "--twice"] if token else [
        "--seed", "1", "--runs", "1" if drop else "20"
    ]
    result = subprocess.run(
        ["bun", TEAR, "test", "receipt.tear.ts", "--json",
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
        print(f"mise run replay {'drop:' if drop else ''}{witness}", flush=True)
    elif result.returncode:
        sys.exit(f"Receipt coverage failed: {report.get('coverage')}")
    else:
        print(f"PASS receipt: {report['totalSteps']} steps", flush=True)
    return failure


def lost(failure):
    return (failure and failure["kind"]["kind"] == "assert"
            and failure["kind"]["name"] == "reopened-receipt"
            and failure["kind"]["observed"] == {"kind": "receipt", "id": 0, "text": ""})


def run(binary, token=""):
    if not TEAR.exists():
        raise RuntimeError("run mise run replay-setup first")
    if not WORKER.is_file() or not os.access(WORKER, os.R_OK):
        raise RuntimeError("missing or unreadable lab/worker.py")
    if not sys.executable or not Path(sys.executable).is_file() or not os.access(sys.executable, os.X_OK):
        raise RuntimeError("Python interpreter unavailable for lab/worker.py")
    subprocess.run(["blood", "build", "-o", binary], cwd=HERE.parents[1], check=True)
    if token:
        raw = token.removeprefix("drop:")
        if not raw.startswith("tpbt1_"):
            raise ValueError("expected a Tear model token")
        return int(bool(trial(binary, raw, drop=raw != token)))
    if trial(binary):
        return 1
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
