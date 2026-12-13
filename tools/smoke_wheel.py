"""Exercise an installed wheel without importing the checkout or reading game files.

Usage: python tools/smoke_wheel.py [wheel-or-directory]
The temporary environment installs the wheel's declared runtime dependencies.
"""
from __future__ import annotations

import argparse
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import venv


INSPECT_INSTALL = '''
import importlib.resources
import json
from pathlib import Path
import sys
import trainerctl

package = Path(trainerctl.__file__).resolve()
if not package.is_relative_to(Path(sys.prefix).resolve()):
    raise RuntimeError(f"trainerctl was imported outside the isolated environment: {package}")
ui = importlib.resources.files("trainerctl").joinpath("ui")
resources = {item.name: item.read_text(encoding="utf-8") for item in ui.iterdir()
             if item.name.endswith((".css", ".js"))}
aliases = json.loads(ui.joinpath("game-aliases.json").read_text(encoding="utf-8"))
if aliases.get("version") != 1 or not aliases.get("aliases"):
    raise RuntimeError("Installed wheel is missing the built-in game aliases")
print(json.dumps({"package": str(package), "resources": resources}))
'''


def require(condition: bool, message: str) -> None:
    if not condition:
        raise RuntimeError(message)


class InlineResources(HTMLParser):
    """Collect inline UI code and reject dependencies on external styles/scripts."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=False)
        self.contents: dict[str, list[str]] = {"style": [], "script": []}
        self.current: str | None = None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values = dict(attrs)
        if tag == "link" and "stylesheet" in (values.get("rel") or "").lower().split():
            raise RuntimeError("Dashboard depends on an external stylesheet")
        if tag == "script" and "src" in values:
            raise RuntimeError("Dashboard depends on an external script")
        if tag in self.contents:
            self.current = tag

    def handle_endtag(self, tag: str) -> None:
        if tag == self.current:
            self.current = None

    def handle_data(self, data: str) -> None:
        if self.current:
            self.contents[self.current].append(data)


def run(command: list[str], *, cwd: Path, env: dict[str, str]) -> str:
    completed = subprocess.run(
        command, cwd=cwd, env=env, capture_output=True, text=True,
        encoding="utf-8", errors="replace", timeout=180,
    )
    if completed.returncode:
        raise RuntimeError(
            f"Command failed ({completed.returncode}): {subprocess.list2cmdline(command)}\n"
            f"{completed.stdout}{completed.stderr}"
        )
    return completed.stdout


def find_wheel(path: Path) -> Path:
    wheels = sorted(path.glob("*.whl")) if path.is_dir() else [path]
    require(len(wheels) == 1, f"Expected exactly one wheel at {path}; found {len(wheels)}")
    wheel = wheels[0].resolve()
    require(wheel.is_file() and wheel.suffix == ".whl", f"Not a wheel: {wheel}")
    return wheel


def check_embedded_resources(html: str, resources: dict[str, str], names: tuple[str, ...]) -> None:
    parser = InlineResources()
    parser.feed(html)
    parser.close()
    for name in names:
        source = resources.get(name, "").strip()
        require(bool(source), f"Installed wheel is missing a nonempty UI resource: {name}")
        tag = "style" if name.endswith(".css") else "script"
        require(source in "".join(parser.contents[tag]), f"Generated page did not embed {name}")


def smoke(wheel: Path) -> None:
    environment = {
        key: value for key, value in os.environ.items()
        if key.upper() not in {"PYTHONPATH", "PYTHONHOME", "PYTHONUSERBASE"}
    }
    environment.update(PYTHONUTF8="1", PIP_DISABLE_PIP_VERSION_CHECK="1")
    with tempfile.TemporaryDirectory(prefix="trainerctl-wheel-") as temporary:
        isolated = Path(temporary).resolve()
        checkout = Path(__file__).resolve().parents[1]
        require(not isolated.is_relative_to(checkout), "Smoke environment must be outside the checkout")
        environment_path = isolated / "venv"
        venv.EnvBuilder(with_pip=True).create(environment_path)
        scripts = environment_path / ("Scripts" if os.name == "nt" else "bin")
        python = str(scripts / ("python.exe" if os.name == "nt" else "python"))
        console = str(scripts / ("trainerctl.exe" if os.name == "nt" else "trainerctl"))
        run([python, "-I", "-m", "pip", "install", str(wheel)], cwd=isolated, env=environment)
        run([python, "-I", "-m", "pip", "check"], cwd=isolated, env=environment)
        installed = json.loads(run(
            [python, "-I", "-c", INSPECT_INSTALL], cwd=isolated, env=environment,
        ))
        print(f"Installed package: {installed['package']}")
        for command in ([console, "--help"], [python, "-I", "-m", "trainerctl", "--help"]):
            help_text = run(command, cwd=isolated, env=environment)
            require(all(name in help_text for name in ("dashboard", "mirror-index")), "CLI help is incomplete")

        fixture = isolated / "fixture"
        fixture.mkdir()
        cli = [python, "-I", "-m", "trainerctl", "--root", str(fixture)]
        run([*cli, "dashboard", "--demo"], cwd=isolated, env=environment)
        dashboard = fixture / ".workbench" / "dashboard-demo.html"
        require(dashboard.is_file(), "Demo dashboard was not written")
        html = dashboard.read_text(encoding="utf-8")
        require("Sample dashboard" in html, "Demo context is missing")
        require(not (fixture / ".workbench" / "state.sqlite3").exists(), "Demo opened local state")

        resources = installed["resources"]
        check_embedded_resources(html, resources, ("dashboard.css", "dashboard.js"))

        library = fixture / "data" / "library"
        for name in ("_meta", "games", "titles", "maps"):
            (library / name).mkdir(parents=True, exist_ok=True)
        (library / "_meta" / "catalog_raw.json").write_text(json.dumps({
            "titles": {"1": {"id": "1", "name": "Fictional Wheel Game", "slug": "wheel-game"}},
            "games": {}, "maps": [],
        }), encoding="utf-8")
        run([*cli, "mirror-index", "config", "--set-root", "data/library"], cwd=fixture, env=environment)
        run([*cli, "mirror-index", "build"], cwd=fixture, env=environment)
        matches = run([*cli, "mirror-index", "search", "Fictional Wheel Game"], cwd=fixture, env=environment)
        require("Fictional Wheel Game" in matches, "Installed CLI did not find the fixture title")
        run([*cli, "mirror-index", "browse", "--library-only"], cwd=fixture, env=environment)
        browser = fixture / ".workbench" / "mirror-catalog" / "browser.html"
        html = browser.read_text(encoding="utf-8")
        require("Fictional Wheel Game" in html, "Browser did not use the installed wheel's fixture catalog")
        check_embedded_resources(html, resources, (
            "dashboard.css", "library-controls.css", "library-controls.js", "mirror-browser.css", "mirror-browser.js",
        ))
        print("Wheel smoke passed: CLI, demo dashboard, library search and offline browser resources")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("wheel", nargs="?", type=Path, default=Path("dist"))
    args = parser.parse_args()
    try:
        smoke(find_wheel(args.wheel))
    except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
        print(f"Wheel smoke failed: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
