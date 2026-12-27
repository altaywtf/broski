"""Compile deliberately broken helpers in disposable copies of the package."""

from pathlib import Path
import shutil
import subprocess
import tempfile


def build(name, file, replacements):
    with tempfile.TemporaryDirectory() as tmp:
        stage = Path(tmp)
        for source in Path.cwd().glob("*.ts"):
            shutil.copy(source, stage)
        (stage / "node_modules").symlink_to(Path.cwd() / "node_modules")
        source = stage / file
        text = source.read_text()
        for before, after in replacements:
            if text.count(before) != 1:
                raise ValueError(f"update control for {before}")
            text = text.replace(before, after)
        source.write_text(text)
        subprocess.run(["bun", "build.ts"], cwd=stage, check=True)
        shutil.copy(stage / "broski-helper", Path("controls") / name)


Path("controls").mkdir(exist_ok=True)
build("markers", "host.ts", [
    ("project: false", "project: true"),
    ("entries.length !== 1 || ", ""),
    ("if ((yield* host.plugin.list", "if (false && (yield* host.plugin.list"),
])
build("missing", "turns.ts", [
    ("host.sessions.interrupt({ sessionID, resume: false })", "Effect.succeed({ interrupted: false })"),
])
build("drift", "host.ts", [
    ("const selected = current(journal, session)", '''if (kind === "primary") {
          init = { ...init, body: JSON.stringify({ model: "mini" }) }
        }
        const selected = current(journal, session)'''),
])
build("misroute", "host.ts", [
    ('const response = await fetch(url,', '''if (kind === "title") {
          url = "http://127.0.0.1:18474/v1/chat/completions"
          headers.set("authorization", "Bearer fixture-alternate")
        }
        const response = await fetch(url,'''),
])
