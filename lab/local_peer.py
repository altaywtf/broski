"""Run only as PID 1 in the disposable Linux CI mount and PID namespaces."""

import fcntl
import os
from pathlib import Path
import select
import shutil
import socket
import subprocess
import sys
import tempfile


def fixture(base):
    user = dict(user=65534, group=65534, extra_groups=[])
    for name, identity in [("service", user), ("client", {})]:
        root = base / name
        root.mkdir(mode=0o700)
        shutil.copy2("./broski", root / "broski")
        (root / "broski").chmod(0o755)
        if identity:
            os.chown(root, 65534, 65534)
        subprocess.run(["./broski", "init"], cwd=root, env={}, check=True, **identity)
        with subprocess.Popen(["./broski", "daemon"], cwd=root, env={}, stdout=subprocess.PIPE, **identity) as app:
            try:
                assert select.select([app.stdout], [], [], 6)[0] and app.stdout.readline() == b"Ready.\n"
                subprocess.run(["./broski", "status"], cwd=root, env={}, check=True, **identity)
                if identity:
                    with socket.socket(socket.AF_UNIX) as peer:
                        peer.settimeout(3)
                        peer.connect(str(root / "broski.sock"))
                        assert not peer.recv(1), "foreign client received a greeting"
                    subprocess.run(["./broski", "status"], cwd=root, env={}, check=True, **identity)
            finally:
                app.kill()
                app.wait(3)

    service, client = base / "service", base / "client"
    with (client / "broski.writer").open() as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        greeting = b"hello 1 " + (client / "broski.local").read_bytes() + b"\n"
        with subprocess.Popen([sys.executable, "-I", "-c", """
import socket, sys
with socket.socket(socket.AF_UNIX) as server:
    server.settimeout(5)
    server.bind("foreign")
    server.listen()
    print("ready", flush=True)
    with server.accept()[0] as conn:
        conn.settimeout(3)
        try:
            conn.sendall(sys.stdin.buffer.readline())
            assert not conn.recv(1), "client sent data to foreign server"
        except (BrokenPipeError, ConnectionResetError):
            pass
"""], cwd=service, env={}, stdin=subprocess.PIPE, stdout=subprocess.PIPE, **user) as server:
            assert server.stdout.readline() == b"ready\n"
            server.stdin.write(greeting)
            server.stdin.flush()
            path = client / "broski.sock"
            (service / "foreign").replace(path)
            os.chown(path, 0, 0)
            path.chmod(0o600)
            result = subprocess.run(["./broski", "status"], cwd=client, env={}, capture_output=True, timeout=4)
            assert result.returncode == 2 and result.stdout == b"Unverified peer.\n", result
            assert server.wait(4) == 0


if __name__ == "__main__":
    if not __debug__ or sys.platform != "linux" or os.getpid() != 1 or os.geteuid() != 0:
        raise SystemExit("requires CI unshare -mnpf --mount-proc")
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run(["mount", "-t", "tmpfs", "-o", "mode=755,nosuid,nodev", "tmpfs", tmp], check=True)
        try:
            fixture(Path(tmp))
        finally:
            subprocess.run(["umount", tmp], check=True)
    print("PASS foreign client and foreign server refused")
