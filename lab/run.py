"""Run the installed binary against two independent sets of pipe fixtures."""

import asyncio
import json
import shutil
import signal
import subprocess
import sys
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def frame(**fields):
    return json.dumps(fields, ensure_ascii=False).encode() + b"\n"


@asynccontextmanager
async def child(directory, *command):
    process = await asyncio.create_subprocess_exec(
        *command,
        cwd=directory,
        env={"HOME": str(directory)},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
    )
    try:
        yield process
    finally:
        if process.returncode is None:
            process.kill()
        await process.wait()


def check_frame(line, **fields):
    received = json.loads(line) if line else None
    if received != fields or any(type(received[k]) is not type(v) for k, v in fields.items()):
        raise AssertionError(f"expected {fields!r}, received {line!r}")
    return line


async def expect(process, **fields):
    return check_frame(await process.stdout.readline(), **fields)


async def clean_exit(process):
    process.stdin.close()
    if await process.wait() or await process.stdout.read():
        raise AssertionError("unexpected output or exit at EOF")


async def kill(process):
    process.kill()
    if await process.wait() != -signal.SIGKILL:
        raise AssertionError("process exited before the lab killed it")
    if await process.stdout.read():
        raise AssertionError("unexpected output before SIGKILL")


async def exercise(binary, name, fast_finished, both_started):
    with tempfile.TemporaryDirectory(prefix="broski-") as tmp:
        directory = Path(tmp)
        installed = shutil.copy2(binary, directory)
        async with child(directory, installed) as app, child(
            directory, sys.executable, "-I", ROOT / "lab/worker.py", name
        ) as worker:
            message = frame(kind="message", id=1, text=name)
            app.stdin.write(message[:5])
            await app.stdin.drain()
            app.stdin.write(message[5:] + frame(kind="status", id=2))
            request = await expect(app, kind="request", id=1, text=name)
            worker.stdin.write(request)
            await expect(worker, kind="received", id=1)
            await expect(app, kind="status", id=2, text="waiting")
            await both_started.wait()

            if name == "slow":
                await fast_finished.wait()
                app.stdin.write(frame(kind="status", id=3))
                await expect(app, kind="status", id=3, text="waiting")
                app.stdin.write(frame(kind="disconnected", id=1))
                await expect(app, kind="hold", id=1, text="")
                app.stdin.write(frame(kind="status", id=3))
                await expect(app, kind="status", id=3, text="hold")
                await kill(worker)
                app.stdin.write(frame(kind="stop", id=1) + frame(kind="status", id=3))
                await expect(app, kind="hold", id=1, text="")
                await expect(app, kind="status", id=3, text="hold")
                app.stdin.write(frame(kind="killed", id=1))
                await expect(app, kind="stopped", id=1, text="")
                app.stdin.write(frame(kind="completed", id=1, text="late"))
                await expect(app, kind="stale", id=1, text="")
            else:
                answer = await expect(worker, kind="completed", id=1, text="ready")
                app.stdin.write(answer)
                await expect(app, kind="reply", id=1, text="ready")
                worker.stdin.close()
                if await worker.wait() or await worker.stdout.read():
                    raise AssertionError("unexpected worker activity")
                fast_finished.set()

            if (directory / "requests").read_bytes() != request:
                raise AssertionError("the worker recorded an unexpected request")
            app.stdin.write(b"not-json\n\xff\n" + frame(kind="status", id=4))
            await expect(app, kind="invalid")
            await expect(app, kind="invalid")
            await expect(app, kind="status", id=4, text="idle")
            await clean_exit(app)

        if name == "slow":
            async with child(directory, installed) as reopened:
                reopened.stdin.write(frame(kind="status", id=5) + frame(kind="receipt", id=6))
                await expect(reopened, kind="status", id=5, text="idle")
                await expect(reopened, kind="receipt", id=1, text="")
                reopened.stdin.write(frame(kind="completed", id=1, text="late"))
                await expect(reopened, kind="stale", id=1, text="")
                await clean_exit(reopened)


async def frame_limit(binary):
    with tempfile.TemporaryDirectory(prefix="broski-limit-") as tmp:
        directory = Path(tmp)
        async with child(directory, shutil.copy2(binary, directory)) as app:
            app.stdin.write(b"x" * 65536 + b"\n" + b"x" * 65537)
            await expect(app, kind="invalid")
            await expect(app, kind="too_large")
            if await app.wait() or await app.stdout.read():
                raise AssertionError("oversized frame did not close the connection cleanly")


async def run(binary):
    fast_finished = asyncio.Event()
    both_started = asyncio.Barrier(2)
    async with asyncio.timeout(10), asyncio.TaskGroup() as group:
        for name in ("slow", "fast"):
            group.create_task(exercise(binary, name, fast_finished, both_started))
        group.create_task(frame_limit(binary))


def exercise_installed(scenario):
    with tempfile.TemporaryDirectory(prefix="broski-build-") as tmp:
        binary = Path(tmp) / "broski"
        subprocess.run(["blood", "build", "-o", binary], cwd=ROOT, check=True)
        asyncio.run(scenario(binary))


if __name__ == "__main__":
    exercise_installed(run)
    print("Isolated processes: fast reply, stalled worker, stop, late reply rejected before and after restart.")
