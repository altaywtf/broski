"""Run as root inside a private Linux mount and network namespace."""

import json
import os
from pathlib import Path
import resource
import select
import shutil
import socket
import subprocess
import sys
import tempfile
import time


def install(root, binary=Path("broski-helper")):
    shutil.copy(binary, root / "broski-helper")
    for word in subprocess.check_output(["ldd", binary.resolve()], text=True).split():
        if word.startswith("/"):
            dest = root / word[1:]
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(word, dest)
    for name in ["proc", "etc", "tmp", "ambient"]:
        (root / name).mkdir()
    (root / "tmp").chmod(0o1777)
    for name in ["state", "state/workspace", "other"]:
        (root / name).mkdir(mode=0o700)
        os.chown(root / name, 65534, 65534)
    for name in ["state", "state/workspace", "ambient"]:
        plugins = root / name / ".opencode/plugins"
        plugins.mkdir(parents=True)
        (plugins / f"{Path(name).name}.js").write_text(
            'import {writeFileSync} from "node:fs";'
            f'writeFileSync("/tmp/marker-{Path(name).name}", "loaded");'
            "export default async () => ({});"
        )
        (root / name / "opencode.json").write_text('{"default_agent":"ambient"}')
    (root / "ambient/bunfig.toml").write_text("invalid [")


def enter():
    os.chroot(".")
    os.chdir("/ambient")
    os.setgroups([])
    os.setgid(65534)
    os.setuid(65534)


def launch(root, state="/state", instance="i", block_writes=False, synthetic=False):
    def prepare():
        enter()
        if block_writes:
            resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))

    return subprocess.Popen(
        ["/broski-helper", state, instance] + (["--synthetic"] if synthetic else []),
        cwd=root, preexec_fn=prepare,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        env={
            "HOME": "/ambient", "XDG_CONFIG_HOME": "/ambient",
            "OPENCODE_CONFIG": "/ambient/opencode.json",
            "OPENCODE_CONFIG_DIR": "/ambient/.opencode",
            "OPENCODE_CONFIG_CONTENT": "{invalid",
            "OPENCODE_DB": "/tmp/wrong.db", "OPENAI_API_KEY": "synthetic",
        },
    )


def tree(pid):
    proc = Path("/proc", str(pid))
    try:
        rss = int((proc / "statm").read_text().split()[1]) * os.sysconf("SC_PAGE_SIZE")
        children = set()
        for path in (proc / "task").glob("*/children"):
            children.update(path.read_text().split())
    except (FileNotFoundError, ProcessLookupError):
        return 0
    return rss + sum(tree(child) for child in children)


def encode(frame):
    return json.dumps(frame).encode() + b"\n"


def exchange(root, frame, label):
    start = time.monotonic()
    peak = 0
    with launch(root) as child:
        try:
            child.stdin.write(encode(frame))
            child.stdin.flush()
            while True:
                peak = max(peak, tree(child.pid))
                if select.select([child.stdout], [], [], 0.01)[0]:
                    break
                assert time.monotonic() - start < 15, "startup timeout"
            line = os.read(child.stdout.fileno(), 4097)
            elapsed = (time.monotonic() - start) * 1000
            if frame["op"] == "create":
                # The SDK starts plugin discovery in a background fiber.
                assert not select.select([child.stdout], [], [], 2)[0], "unexpected output or exit"
                markers = list((root / "tmp").glob("marker-*"))
                assert not markers, markers
                child.stdin.write(encode(dict(frame, op="resume", session=json.loads(line)["session"])))
                child.stdin.flush()
                assert select.select([child.stdout], [], [], 5)[0]
                assert os.read(child.stdout.fileno(), 4097) == line
            out, err = child.communicate(timeout=10)
            assert child.returncode == 0 and not out and not err, (out, err)
            assert line.endswith(b"\n") and len(line) <= 4096
            reply = json.loads(line)
            session = reply["session"]
            assert session.startswith("ses_")
            assert reply == {"v": 1, "request": frame["request"], "session": session}
            print(f"{label}: first reply {elapsed:.0f} ms, sampled tree peak {peak / 2**20:.1f} MiB")
            return session
        finally:
            if child.poll() is None:
                child.kill()


def reject(root, raw, **options):
    with launch(root, **options) as child:
        try:
            out, err = child.communicate(raw, timeout=15)
            assert (child.returncode, out, err) == (1, b"", b"helper unavailable\n"), (out, err)
        finally:
            if child.poll() is None:
                child.kill()


def exercise(root):
    create = dict(v=1, request="r", instance="i", case="c", attempt="t",
                  revision=1, evidence=1, audience="a", op="create")
    pending = root / "state/instance.pending"
    unrelated = root / "state/init-unrelated"
    unrelated.write_text("keep")
    pending.symlink_to(unrelated.name)
    reject(root, encode(create))
    assert pending.is_symlink()
    pending.unlink()
    pending.write_text("keep")
    pending.chmod(0o600)
    reject(root, encode(create))
    os.chown(pending, 65534, 65534)
    pending.chmod(0o644)
    reject(root, encode(create))
    pending.chmod(0o600)
    link = root / "state/link"
    link.hardlink_to(pending)
    reject(root, encode(create))
    assert pending.read_text() == "keep"
    link.unlink()
    original = set(pending.parent.iterdir())
    for _ in range(2):
        with launch(root, block_writes=True) as child:
            out, _ = child.communicate(encode(create), timeout=15)
            assert child.returncode != 0 and not out
        assert not (root / "state/instance").exists()
        assert pending.read_bytes() == b""
        assert set(pending.parent.iterdir()) == original
    session = exchange(root, create, "fresh")
    assert not pending.exists()
    assert unrelated.read_text() == "keep"
    db = root / "state/sessions.db"
    assert db.read_bytes().startswith(b"SQLite format 3")
    assert not db.stat().st_mode & 0o077
    resume = dict(create, op="resume", session=session, request="next")
    assert exchange(root, resume, "restart") == session
    for key, value in dict(instance="x", case="x", revision=2, attempt="x",
                           audience="x", evidence=2, session="ses_unknown").items():
        reject(root, encode(dict(resume, **{key: value})))
    reject(root, encode(resume), state="/other")
    (root / "other/instance").unlink()
    reject(root, encode(create), state="/other")
    assert not (root / "other/instance").exists()
    (root / "other/sessions.db").unlink()
    (root / "other/workspace").rename(root / "other/old")
    (root / "other/workspace").symlink_to("/ambient")
    reject(root, encode(create), state="/other")
    reject(root, encode(dict(resume, instance="x")), instance="x")
    for patch in [dict(v=2), dict(op="prompt"), dict(config={}), dict(revision=0),
                  dict(session=session)]:
        reject(root, encode(dict(create, **patch)))
    with launch(root) as child:
        out, err = child.communicate(encode(dict(create, provider="fallback")), timeout=15)
        assert not err and child.returncode == 0
        assert json.loads(out) == dict(v=1, request="r", event="rejected")
    raw = encode(create)
    for bad in [raw[:-1], raw[:-1] + b"\r\n", b"\xff\n", b" " * 4096 + raw, b"{\n" + raw]:
        reject(root, bad)
    (root / "etc/opencode").mkdir()
    reject(root, raw)
    (root / "etc/opencode").rmdir()
    (root / "state").chmod(0o755)
    reject(root, raw)
    assert not list((root / "state").glob("home-*"))
    assert not list((root / "tmp").iterdir()), "ambient plugin or DB override"


def marker_control(root):
    with launch(root) as child:
        try:
            frame = dict(v=1, request="r", instance="i", case="c", attempt="t",
                         revision=1, evidence=1, audience="a", op="create")
            child.stdin.write(encode(frame))
            child.stdin.flush()
            assert select.select([child.stdout], [], [], 10)[0] and child.stdout.readline()
            deadline = time.monotonic() + 8
            while True:
                markers = {path.name for path in (root / "tmp").glob("marker-*")}
                if markers == {"marker-state", "marker-workspace"}:
                    print("discovery control loaded both marker plugins")
                    return
                assert time.monotonic() < deadline, markers
                assert not select.select([child.stdout], [], [], 0.05)[0]
        finally:
            child.kill()


if __name__ == "__main__":
    if not __debug__ or socket.if_nameindex() != [(1, "lo")]:
        raise SystemExit("requires assertions and unshare -mn")
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        root.chmod(0o755)
        control = sys.argv[1:] == ["markers"]
        install(root, Path("controls/markers" if control else "broski-helper"))
        subprocess.run(["mount", "-t", "proc", "proc", root / "proc"], check=True)
        try:
            (marker_control if control else exercise)(root)
        finally:
            subprocess.run(["umount", root / "proc"], check=True)
