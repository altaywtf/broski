"""Check offline work budgets and compare installed binaries in matched pairs."""

import argparse
import ctypes
import hashlib
import json
import os
import platform
import resource
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from contextlib import suppress
from pathlib import Path
from statistics import median

ROOT = Path(__file__).resolve().parents[2]
PAIRS = 12
DELAY = 0.050
LINUX = sys.platform == "linux"
CHILDREN = Path("/proc/thread-self/children")
LAUNCHER = [] if LINUX else [
    "/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)(deny process-fork)"
]


def frame(kind, id, text=""):
    return {"kind": kind, "id": id, "text": text}


def encode(*frames):
    return b"".join(json.dumps(f).encode() + b"\n" for f in frames)


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise AssertionError("duplicate JSON field")
    return fields


def decode(stdout):
    if not stdout:
        return []
    if not stdout.endswith(b"\n") or b"\r" in stdout:
        raise AssertionError("expected LF framing")
    return [json.loads(line.decode("utf-8"), object_pairs_hook=unique_fields)
            for line in stdout[:-1].split(b"\n")]


MESSAGE = frame("message", 1, "hello")
DONE = frame("completed", 1, "ready")
STATUS = frame("status", 2)
INTAKE = (
    encode(MESSAGE, DONE, STATUS),
    [frame("request", 1, "hello"), frame("reply", 1, "ready"), frame("status", 2, "idle")],
)
REOPEN = (
    encode(frame("receipt", 3), MESSAGE, STATUS),
    [frame("receipt", 1), frame("duplicate", 1), frame("status", 2, "idle")],
)
CASES = {"empty": [(b"", [])], "intake": [INTAKE], "restart": [INTAKE, REOPEN]}


def counts(runs):
    kinds = [f["kind"] for _, frames in runs for f in frames]
    return {
        "starts": len(runs),
        "inputs": sum(data.count(b"\n") for data, _ in runs),
        "requests": kinds.count("request"),
        "replies": kinds.count("reply"),
        "statuses": kinds.count("status"),
    }


BUDGETS = {name: counts(case) for name, case in CASES.items()}


def check(name, runs):
    actual = counts(runs)
    if actual != BUDGETS[name]:
        raise AssertionError(f"{name} counts: expected {BUDGETS[name]}, got {actual}")
    for (_, expected), (_, received) in zip(CASES[name], runs, strict=True):
        if received != expected or any(type(f["id"]) is not int for f in received):
            raise AssertionError(f"{name} output: expected {expected}, got {received}")


def child_cpu():
    usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    return usage.ru_utime + usage.ru_stime


def deadline(signum, frame):
    raise TimeoutError("Broski exceeded 10 seconds")


def prepare_accounting():
    if LINUX:
        pr_set_child_subreaper = 36
        if ctypes.CDLL(None, use_errno=True).prctl(pr_set_child_subreaper, 1, 0, 0, 0):
            raise OSError(ctypes.get_errno(), "cannot become a child subreaper")
        if CHILDREN.read_text().strip():
            raise RuntimeError("accounting requires an isolated driver")
    elif sys.platform != "darwin":
        raise RuntimeError("unsupported process accounting platform")


def reap_adopted():
    if not LINUX:
        return []
    abandoned = []
    while children := CHILDREN.read_text().split():
        for child in children:
            pid = int(child)
            abandoned.append(pid)
            with suppress(ProcessLookupError):
                os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
    return abandoned


def launch(command, directory, data, delay=0):
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        previous = signal.signal(signal.SIGALRM, deadline)
        try:
            elapsed, cpu = measure(command, directory, data, delay, out, err)
        finally:
            signal.signal(signal.SIGALRM, previous)
        err.seek(0)
        if stderr := err.read():
            raise AssertionError(f"unexpected stderr {stderr!r}")
        out.seek(0)
        return out.read(), elapsed, cpu


def measure(command, directory, data, delay, out, err):
    process = None
    terminating = False
    finished = False

    def terminate(signum, frame):
        nonlocal terminating
        terminating = True
        if process is not None:
            raise SystemExit(128 + signum)

    previous = signal.signal(signal.SIGTERM, terminate)
    try:
        cpu = child_cpu()
        start = time.perf_counter_ns()
        process = subprocess.Popen(
            command, cwd=directory, env={"HOME": str(directory)}, start_new_session=True,
            stdin=subprocess.PIPE, stdout=out, stderr=err,
        )
        if terminating:
            raise SystemExit(128 + signal.SIGTERM)
        signal.alarm(10)
        if os.getsid(process.pid) != process.pid or os.getpgid(process.pid) != process.pid:
            raise AssertionError("invalid launch session or process group")
        if delay:
            time.sleep(delay)
        process.communicate(data)
        try:
            os.killpg(process.pid, 0)
        except ProcessLookupError:
            elapsed = time.perf_counter_ns() - start
            finished = True
        else:
            raise AssertionError("leftover process in Broski group")
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        try:
            if process is not None and not finished:
                with suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
                process.wait()
            abandoned = reap_adopted()
        finally:
            signal.signal(signal.SIGTERM, previous)
    if abandoned:
        raise AssertionError(f"leftover process adopted by driver: {abandoned}")
    if process.returncode:
        raise AssertionError(f"exit {process.returncode}")
    return elapsed, round((child_cpu() - cpu) * 1e9)


def sample(binary, name, *, delay=0):
    runs = []
    wall = cpu = 0
    with tempfile.TemporaryDirectory(prefix="broski-state-") as tmp:
        for data, _ in CASES[name]:
            stdout, elapsed, used = launch([*LAUNCHER, binary], tmp, data, delay)
            wall += elapsed
            cpu += used
            runs.append((data, decode(stdout)))
    check(name, runs)
    return runs, {"wall_ns": wall, "tree_cpu_ns": cpu}


def reject(label, reason, action):
    try:
        action()
    except AssertionError as error:
        if not str(error).startswith(reason):
            raise
        print(f"PASS rejected {label}")
        return
    raise AssertionError(f"missed negative control: {label}")


def check_cpu(measured, reported):
    if reported <= 0 or measured < reported:
        raise AssertionError(f"missing descendant CPU: {measured} ns for {reported} ns reported")


def verify(binary):
    for name in CASES:
        sample(binary, name)
        print(f"PASS {name}: {BUDGETS[name]}")
    [(data, frames)], _ = sample(binary, "intake")
    request, reply, status = frames

    def fault(label, reason, *outputs):
        reject(label, f"intake {reason}:", lambda: check("intake", [(data, list(outputs))]))

    fault("extra request", "counts", request, request, reply, status)
    fault("wrong answer at equal counts", "output", request, dict(reply, text="wrong"), status)
    fault("boolean ID", "output", dict(request, id=True), reply, status)
    fault("missing status", "counts", request, reply)
    fault("extra frame", "output", request, reply, status, frame("unexpected", 3))
    duplicate = encode(*frames).replace(b'"id": 1', b'"id": 0, "id": 1', 1)
    reject("duplicate key", "duplicate JSON", lambda: decode(duplicate))
    cr = encode(*frames).replace(b"\n", b"\r", 1)
    reject("CR separator", "expected LF", lambda: decode(cr))

    with tempfile.TemporaryDirectory() as tmp:
        if version(Path(tmp) / "missing-compiler", "--version") is not None:
            raise AssertionError("expected unavailable compiler metadata")
        fixture = [sys.executable, "-I", ROOT / "lab/bench/descendant.py"]
        output, _, cpu = launch([*fixture, "wait"], tmp, b"")
        reported, parent = map(int, output.splitlines())
        check_cpu(cpu - parent, reported)
        print(f"PASS waited descendant: {reported} ns of {cpu} ns total CPU")
        reject("omitted child CPU", "missing descendant CPU",
               lambda: check_cpu(cpu - parent - reported, reported))
        reject("abandoned child", "leftover process", lambda: launch([*fixture, "leak"], tmp, b""))
        if LINUX:
            reject("escaped child", "leftover process adopted",
                   lambda: launch([*fixture, "escape"], tmp, b""))
        else:
            launch([*LAUNCHER, *fixture, "deny"], tmp, b"")
            print("PASS candidate fork denied")
        try:
            launch([*fixture, "terminate"], tmp, b"")
        except SystemExit as error:
            if error.code != 128 + signal.SIGTERM:
                raise
        else:
            raise AssertionError("missed SIGTERM")
        try:
            os.killpg(int((Path(tmp) / "group").read_text()), 0)
        except ProcessLookupError:
            print("PASS SIGTERM cleanup")
        else:
            raise AssertionError("SIGTERM left a running group")


def spread(values):
    return {"median": median(values), "range": [min(values), max(values)]}


def compare(binaries, name, delay):
    delays = {"A": 0, "B": delay}
    pairs = []
    for i in range(PAIRS):
        order = "BA" if i % 2 else "AB"
        pair = {"order": order}
        for key in order:
            _, pair[key] = sample(binaries[key], name, delay=delays[key])
        pairs.append(pair)
    ratios = [p["B"]["wall_ns"] / p["A"]["wall_ns"] for p in pairs]
    losses = sum(r > 1 for r in ratios)
    return {
        "pairs": pairs,
        "wall_ns": {k: spread([p[k]["wall_ns"] for p in pairs]) for k in "AB"},
        "ratio": spread(ratios),
        "losses": losses,
        "regression": losses >= 11 and median(ratios) >= 1.15,
    }


def version(*command):
    try:
        output = subprocess.check_output(
            command, text=True, errors="replace", stderr=subprocess.DEVNULL, timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return output.strip().partition("\n")[0] or None


def bench(binaries, calibrate):
    report = {
        "system": platform.system(), "kernel": platform.release(), "arch": platform.machine(),
        "cpus": os.cpu_count(), "load": os.getloadavg(),
        "cpu": version("sysctl", "-n", "machdep.cpu.brand_string")
        if sys.platform == "darwin" else platform.processor() or platform.machine(),
        "python": platform.python_version(), "blood": version("blood", "--version"),
        "clang": version(os.environ.get("BLOOD_CC") or "clang", "--version"),
        "mise": version("mise", "--version"),
        "sha256": {k: hashlib.sha256(path.read_bytes()).hexdigest() for k, path in binaries.items()},
        "accounting": "wall through group exit; CPU includes waited descendants (RUSAGE_CHILDREN)",
        "scope": "Linux child subreaper" if LINUX else "macOS single process including sandbox-exec",
        "budgets": BUDGETS,
    }
    failed = False
    rounds = [("identical", 0), ("delayed", DELAY)] if calibrate else [("comparison", 0)]
    for label, delay in rounds:
        for name in CASES:
            sample(binaries["A"], name)
            sample(binaries["B"], name, delay=delay)
        results = {name: compare(binaries, name, delay) for name in CASES}
        report[label] = {"delay_seconds_per_B_start": delay, "cases": results}
        failed |= any(result["regression"] != bool(delay) for result in results.values())
    print(json.dumps(report, indent=2))
    return int(failed)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify", action="store_true")
    parser.add_argument("paths", nargs="*", type=Path)
    args = parser.parse_args()
    if args.paths and (args.verify or len(args.paths) != 2):
        parser.error("provide both baseline and candidate, or neither for calibration")
    prepare_accounting()
    with tempfile.TemporaryDirectory(prefix="broski-bench-") as tmp:
        binaries = {key: Path(tmp) / key for key in "AB"}
        if args.paths:
            for source, dest in zip(args.paths, binaries.values(), strict=True):
                shutil.copy(source, dest)
        else:
            subprocess.run(["blood", "build", "-o", binaries["A"]], cwd=ROOT,
                           stdout=sys.stderr, check=True)
            if args.verify:
                return verify(binaries["A"])
            shutil.copy(binaries["A"], binaries["B"])
        return bench(binaries, not args.paths)


if __name__ == "__main__":
    sys.exit(main())
